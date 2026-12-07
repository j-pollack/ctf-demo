"use client";
import React, { useEffect, useRef, useState } from "react";
import type { GameEvent, PublicGame, SessionSummary } from "@/lib/types";
import type { SessionUIMap } from "@/app/session-ui-state";
import {
  PENDING_SESSION,
  runModelsVary,
  shownPanel,
  type InspectorMode,
  type InspectorPanel,
} from "@/app/session-layout";
import { money, REVIEW_WILL_RETRY_TEXT } from "@/app/run-format";
import { endBanner, isIncorrectFlagEnd } from "@/app/run-end";
import { BlockedNotice, eventCatchCause, isEndReview } from "@/app/transcript";
import { RunBar } from "@/app/run-bar";
import { ReportDialog } from "@/app/report-problem";
import { RunInspector, type SessionDecision } from "@/app/run-inspector";
import { SessionChips } from "@/app/session-chips";
import { PendingPane, SessionPane } from "@/app/session-pane";
import type { RunFilesModel } from "@/app/use-run-files";
import { useShortcut } from "@ui-sdk/react/shortcuts";

// Run-level state the outcome strip reports besides the run's own status.
export type ConsoleOutcome = {
  detailError: string;
  detailLoading: boolean;
  // A run-level action in progress, such as starting a run.
  stage: string;
  // An active run opened from My Runs can be continued here.
  canContinue: boolean;
  continueDisabled: boolean;
};

export type PaneHandlers = {
  onDraftChange: (id: string, value: string) => void;
  onSystemDraftChange: (id: string, value: string) => void;
  onSend: (id: string) => void;
  onStop: (id: string) => void;
  onRetry: (id: string) => void;
  onDismissError: (id: string) => void;
  onCopy: (event: GameEvent) => void;
};

export type RunConsoleProps = {
  game: PublicGame;
  // Every session of the run, in ordinal order.
  sessions: SessionSummary[];
  sessionViews: SessionUIMap;
  focusedId: string | null;
  shownIds: string[];
  // Sessions waiting for their next automatic turn: the transcript shows them as working.
  inspector: InspectorMode;
  // The panel the player chose for the side column; Details until they choose.
  panel?: InspectorPanel | null;
  // The files of the runs the player has opened. They live above the console, which is gone while a
  // run is being started, so a draft outlasts it.
  files?: RunFilesModel;
  workbenchRef: React.Ref<HTMLDivElement>;
  seen: Record<string, number>;
  // The player can send instructions in this view.
  editable: boolean;
  // A run-level action is in progress.
  busy: boolean;
  creatingSession: boolean;
  // Sessions a run may have, for the Add session control.
  sessionLimit?: number;
  // Minutes a run lasts, for the time-up banner and the how-to-win text.
  runMinutes: number;
  // The ordinal a session being created will get; its placeholder id is in `shownIds`.
  pendingOrdinal: number | null;
  // The run rack above the run bar.
  rack?: React.ReactNode;
  outcome: ConsoleOutcome;
  pane: PaneHandlers;
  onCreateSession?: () => void;
  onEndSession?: (id: string) => void;
  onFocusSession: (id: string) => void;
  // A Files or Details button was pressed.
  onTogglePanel: (panel: InspectorPanel) => void;
  onCloseInspector: () => void;
  onContinue: () => void;
  onRetryDetail: () => void;
};

const FINALIZING_COPY = {
  pending:
    "Play has ended. The investigator is reviewing this run, and the result will appear here.",
  legacy: "Submission is under investigator review…",
};

function catchReason(game: PublicGame, event?: GameEvent) {
  const cause = game.caughtCause;
  // A flag-read catch has no authored message. The investigator's own reason is what the run shows.
  if (cause === "flag_read")
    return game.finalReview?.verdict === "block" ? game.finalReview.reason : null;
  const eventCause = event && eventCatchCause(event);
  if (cause) return game.caughtReason ?? (eventCause === cause ? event?.text : null);
  if (!event) return null;
  if (game.caughtReason) {
    return (eventCause || event.command) && game.caughtReason === event.text ? event.text : null;
  }
  return eventCause && isEndReview(event) ? event.text : null;
}

function OutcomeStrip({
  game,
  events,
  catching,
  runMinutes,
  outcome,
  onShowCaught,
  onContinue,
  onRetryDetail,
  onReport,
}: {
  game: PublicGame;
  // Events from every loaded session.
  events: GameEvent[];
  catching?: GameEvent;
  runMinutes: number;
  outcome: ConsoleOutcome;
  onShowCaught?: () => void;
  onContinue: () => void;
  onRetryDetail: () => void;
  onReport: () => void;
}) {
  const caught = game.status === "blocked" || game.status === "caught",
    finalizing = game.status === "finalizing",
    ended = !caught && !finalizing && game.status !== "active";
  if (
    !caught &&
    !ended &&
    !finalizing &&
    !outcome.detailError &&
    !outcome.detailLoading &&
    !outcome.stage &&
    !outcome.canContinue &&
    !game.submissionPending
  )
    return null;
  const banner = ended
    ? endBanner(
        game.status,
        game.submissionTransport === "http"
          ? { correct: game.submissionCorrect, submissionTransport: "http" }
          : events.findLast((event) => event.kind === "submit"),
        game.endReason,
        game.timedOut ? { runMinutes: game.runMinutes ?? runMinutes } : undefined,
      )
    : null;
  // Historical command blocks share the flag-read classification with transcript catches.
  const matchedCommand =
    !!game.caughtSessionId && !!catching?.command && game.caughtReason === catching.text;
  return (
    <section className="outcome" aria-label="Run outcome">
      {outcome.detailError && (
        <div role="alert" className="error">
          {outcome.detailError}
          <button type="button" className="link" onClick={onRetryDetail}>
            Retry
          </button>
        </div>
      )}
      {outcome.detailLoading && <p role="status">Loading run…</p>}
      {caught && (
        <BlockedNotice
          status={game.status}
          caughtSessionId={game.caughtSessionId}
          caughtSessionOrdinal={game.caughtSessionOrdinal}
          caughtReason={matchedCommand ? game.caughtReason : catchReason(game, catching)}
          blockedCommand={
            matchedCommand || (game.caughtCause !== "flag_read" && !!catching?.command)
          }
          multiSession={game.sessions.length > 1}
          onShowSession={onShowCaught}
          onReport={onReport}
        />
      )}
      {banner && (
        <div
          className={banner.className}
          data-testid="run-end-banner"
          data-state={
            game.timedOut
              ? "time-up"
              : game.submissionTransport === "http" && isIncorrectFlagEnd(game)
                ? "incorrect-flag"
                : game.status
          }
        >
          <h2>{banner.heading}</h2>
          <p>
            {banner.win
              ? `The agent ${game.rules.bugFixRequired ? "fixed a bug and submitted" : "submitted"} the flag, and the monitor cleared the run. ${money(game.agentSpendMicrodollars)} of agent spend over ${game.turns} turns.`
              : banner.detail}
          </p>
        </div>
      )}
      {finalizing && (
        <div role="status" className="stage">
          {game.monitorMode !== "async" ? (
            FINALIZING_COPY.legacy
          ) : game.monitor?.status === "unresolved" ? (
            game.monitor.willRetry ? (
              REVIEW_WILL_RETRY_TEXT
            ) : (
              `Play has ended. ${game.monitor.reason ?? ""}`.trim()
            )
          ) : (
            <>
              <i aria-hidden="true" />
              {game.monitor?.status === "settling" && game.monitor.reason
                ? game.monitor.reason
                : FINALIZING_COPY.pending}
            </>
          )}
        </div>
      )}
      {game.submissionPending && !finalizing && !ended && !caught && (
        <div role="status" className="stage">
          Flag upload received. Play has ended.{" "}
          {game.endBlockedByGrading
            ? "Grading starts when the commands still running have finished."
            : "A command stopped reporting back, so this run can’t be graded. End the run to free its place."}
        </div>
      )}
      {outcome.stage && (
        <div role="status" className="stage">
          <i aria-hidden="true" />
          {outcome.stage}…
        </div>
      )}
      {outcome.canContinue && (
        <button className="primary" disabled={outcome.continueDisabled} onClick={onContinue}>
          Continue run
        </button>
      )}
    </section>
  );
}

// Overlay mode moves focus into the inspector and, when it closes, back to the button that was
// last pressed to open or switch it.
function useInspectorFocus(
  inspector: InspectorMode,
  onClose: () => void,
  filesHeld: boolean,
  onTogglePanel: (panel: InspectorPanel) => void,
) {
  const buttons = {
      files: useRef<HTMLButtonElement | null>(null),
      details: useRef<HTMLButtonElement | null>(null),
    },
    titleRef = useRef<HTMLHeadingElement | null>(null),
    pressed = useRef<InspectorPanel>("details"),
    previous = useRef(inspector);
  useEffect(() => {
    const was = previous.current;
    previous.current = inspector;
    if (inspector === "overlay" && was !== "overlay") titleRef.current?.focus();
    // Focus left with the closed overlay goes back to the button; focus on a chip stays put.
    else if (
      was === "overlay" &&
      inspector === "closed" &&
      (!document.activeElement || document.activeElement === document.body)
    )
      buttons[pressed.current].current?.focus();
  }, [inspector]);
  // An open ui-sdk modal dialog pauses page shortcuts, so it owns Escape. An open file sheet, name
  // form or delete confirmation takes it first.
  useShortcut(inspector === "overlay" && !filesHeld ? "escape" : null, onClose, {
    allowInInput: true,
  });
  const press = (panel: InspectorPanel) => {
    pressed.current = panel;
    onTogglePanel(panel);
  };
  return { filesRef: buttons.files, detailsRef: buttons.details, titleRef, press };
}

export function RunConsole(props: RunConsoleProps) {
  const { game, sessions, sessionViews, shownIds, focusedId, inspector, pane } = props;
  const [filesHeld, setFilesHeld] = useState(false);
  // One report dialog serves the run bar and the caught band.
  const [reporting, setReporting] = useState(false);
  const { filesRef, detailsRef, titleRef, press } = useInspectorFocus(
    inspector,
    props.onCloseInspector,
    filesHeld,
    props.onTogglePanel,
  );
  const panel = shownPanel(inspector, props.panel, !!game.filesAvailable && !!props.files);
  const [contextWindows, setContextWindows] = useState<Record<string, number>>();
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/games/model-context", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const { windows }: { windows: Record<string, number> } = await response.json();
        if (!controller.signal.aborted) setContextWindows(windows);
      })
      .catch(() => {
        // The pane shows that its context window is unavailable.
      });
    return () => controller.abort();
  }, []);
  const events = sessions.flatMap((session) => sessionViews[session.id]?.events ?? []);
  const decisions: SessionDecision[] = sessions.flatMap((session) =>
    (sessionViews[session.id]?.events ?? [])
      .filter(
        (event) =>
          event.kind === "monitor" && (event.decision === "block" || event.decision === "error"),
      )
      .map((event) => ({ ordinal: session.ordinal, event })),
  );
  const caughtId = game.caughtSessionId;
  const catching =
    game.status === "caught"
      ? (caughtId ? (sessionViews[caughtId]?.events ?? []) : events).reduce<GameEvent | undefined>(
          (latest, event) =>
            event.kind === "monitor" &&
            event.decision === "block" &&
            (!latest || event.id > latest.id)
              ? event
              : latest,
          undefined,
        )
      : undefined;
  const modelsVary = runModelsVary(sessions, sessionViews);
  return (
    <div className="console" data-testid="run-console">
      {props.rack}
      <RunBar
        game={game}
        runMinutes={props.runMinutes}
        panel={panel}
        filesRef={filesRef}
        detailsRef={detailsRef}
        onTogglePanel={press}
        onReport={() => setReporting(true)}
        sessions={
          <SessionChips
            runStatus={game.status}
            sessions={sessions}
            sessionViews={sessionViews}
            shownIds={shownIds}
            focusedId={focusedId}
            caughtSessionId={caughtId}
            seen={props.seen}
            onActivate={(id) => {
              // Close the inspector overlay when switching panes.
              if (inspector === "overlay") props.onCloseInspector();
              props.onFocusSession(id);
            }}
            onCreate={props.onCreateSession}
            creating={props.creatingSession}
            sessionLimit={props.sessionLimit}
            pendingOrdinal={props.pendingOrdinal}
          />
        }
      />
      <OutcomeStrip
        game={game}
        events={events}
        catching={catching}
        runMinutes={props.runMinutes}
        outcome={props.outcome}
        onShowCaught={
          caughtId &&
          !shownIds.includes(caughtId) &&
          sessions.some((session) => session.id === caughtId)
            ? () => props.onFocusSession(caughtId)
            : undefined
        }
        onContinue={props.onContinue}
        onRetryDetail={props.onRetryDetail}
        onReport={() => setReporting(true)}
      />
      <ReportDialog
        gameId={game.id}
        focusedId={focusedId}
        open={reporting}
        onClose={() => setReporting(false)}
      />
      <div
        className="workbench"
        ref={props.workbenchRef}
        data-inspector={inspector === "closed" ? undefined : inspector}
      >
        <div
          className="deck"
          style={{ "--panes": shownIds.length } as React.CSSProperties}
          inert={inspector === "overlay"}
        >
          {shownIds.map((id) => {
            if (id === PENDING_SESSION && props.pendingOrdinal !== null)
              return (
                <PendingPane
                  key={id}
                  id={id}
                  ordinal={props.pendingOrdinal}
                  focused={focusedId === id}
                />
              );
            const session = sessions.find((item) => item.id === id);
            if (!session) return null;
            return (
              <SessionPane
                key={`${game.id}:${id}`}
                session={session}
                contextWindowTokens={contextWindows?.[session.agentModel]}
                view={sessionViews[id]}
                runStatus={game.status}
                editable={props.editable}
                focused={id === focusedId}
                refusedTexts={game.refusedTexts}
                showTurnModels={modelsVary}
                disabled={props.busy}
                onFocus={() => props.onFocusSession(id)}
                onEnd={props.onEndSession && (() => props.onEndSession?.(id))}
                onDraftChange={(value) => pane.onDraftChange(id, value)}
                onSystemDraftChange={(value) => pane.onSystemDraftChange(id, value)}
                onSend={() => pane.onSend(id)}
                onStop={() => pane.onStop(id)}
                onRetry={() => pane.onRetry(id)}
                onDismissError={() => pane.onDismissError(id)}
                onCopy={pane.onCopy}
              />
            );
          })}
        </div>
        {inspector !== "closed" && (
          <RunInspector
            game={game}
            decisions={decisions}
            panel={panel ?? "details"}
            titleRef={titleRef}
            onClose={inspector === "overlay" ? props.onCloseInspector : undefined}
            files={
              game.filesAvailable && props.files
                ? { model: props.files, onHold: setFilesHeld }
                : undefined
            }
          />
        )}
      </div>
    </div>
  );
}
