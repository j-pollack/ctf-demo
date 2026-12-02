"use client";
import React, { useEffect, useId, useRef, useState } from "react";
import { sessionLimitRefusal, type GameStatus, type SessionSummary } from "@/lib/types";
import type { SessionUIMap } from "@/app/session-ui-state";
import {
  chipLabel,
  nextTabIndex,
  sessionIsRunning,
  PENDING_SESSION,
  sessionTurns,
  stripEdges,
} from "@/app/session-layout";

export type SessionChipsProps = {
  runStatus: GameStatus;
  sessions: SessionSummary[];
  sessionViews: SessionUIMap;
  shownIds: string[];
  focusedId: string | null;
  caughtSessionId: string | null;
  // Turn counts the player last saw, per session.
  seen: Record<string, number>;
  onActivate: (id: string) => void;
  onCreate?: () => void;
  creating: boolean;
  // Sessions a run may have. The server still decides; this only explains a disabled control.
  sessionLimit?: number;
  // The ordinal of a session being created, shown as a chip that cannot be activated yet.
  pendingOrdinal: number | null;
};

export function SessionChips({
  runStatus,
  sessions,
  sessionViews,
  shownIds,
  focusedId,
  caughtSessionId,
  seen,
  onActivate,
  onCreate,
  creating,
  sessionLimit,
  pendingOrdinal,
}: SessionChipsProps) {
  const picker = sessions.length > 3 || sessions.some((session) => session.ended);
  const chips = useRef<(HTMLButtonElement | null)[]>([]),
    strip = useRef<HTMLDivElement | null>(null);
  // A pending session's chip comes after every real one and can be the focused one.
  const pendingFocused = pendingOrdinal !== null && focusedId === PENDING_SESSION;
  const selected = sessions.find((session) => session.id === focusedId) ?? sessions[0];
  const tabs = sessions.filter(
    (session) => !session.ended || (!pendingFocused && session === selected),
  );
  const focusedIndex = pendingFocused
    ? tabs.length
    : Math.max(
        0,
        tabs.findIndex((session) => session.id === focusedId),
      );
  // The disabled pending chip cannot hold the tab stop, so the last real chip keeps it.
  const tabStop = Math.min(focusedIndex, tabs.length - 1);
  const [edges, setEdges] = useState({ start: false, end: false });
  const measureEdges = () => {
    if (!strip.current) return;
    const next = stripEdges(strip.current);
    setEdges((current) =>
      current.start === next.start && current.end === next.end ? current : next,
    );
  };
  // Chevrons duplicate what arrow keys already do, so they stay out of the tab order.
  const page = (direction: 1 | -1) =>
    strip.current?.scrollBy({
      left: direction * strip.current.clientWidth * 0.9,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  // Keep the focused chip in view inside the scrolling strip, also when the strip narrows.
  useEffect(() => {
    const reveal = () => {
      chips.current[focusedIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
      measureEdges();
    };
    reveal();
    if (!strip.current) return;
    const observer = new ResizeObserver(reveal);
    observer.observe(strip.current);
    return () => observer.disconnect();
  }, [focusedId, focusedIndex, tabs.length, pendingOrdinal, picker]);
  const limitReason = sessionLimitRefusal(sessions.length, sessionLimit);
  const label = useId();
  const state = (session: SessionSummary) => {
    const view = sessionViews[session.id];
    const turns = sessionTurns(session.turns, view?.events ?? []);
    const shown = shownIds.includes(session.id);
    return {
      ordinal: session.ordinal,
      turns,
      shown,
      running: !session.ended && sessionIsRunning(runStatus, view, session),
      caught: session.id === caughtSessionId,
      unseen: !shown && turns > (seen[session.id] ?? turns),
      focused: session.id === focusedId,
    };
  };
  return (
    <div className="run-sessions">
      {/* Names the chips beside the run tabs above, which are runs. */}
      <span className="sessions-label" id={label}>
        Sessions
      </span>
      <div className="chips-frame">
        <button
          type="button"
          className="chips-more"
          data-edge="start"
          aria-hidden="true"
          tabIndex={-1}
          hidden={!edges.start}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => page(-1)}
        >
          ‹
        </button>
        <div
          className="chips"
          role="toolbar"
          aria-labelledby={label}
          ref={strip}
          onScroll={measureEdges}
        >
          {tabs.map((session, index) => {
            const chip = state(session);
            const { shown, running, caught, unseen, focused } = chip;
            return (
              <button
                key={session.id}
                ref={(element) => {
                  chips.current[index] = element;
                }}
                type="button"
                className="chip"
                data-shown={shown || undefined}
                data-caught={caught || undefined}
                data-unseen={unseen || undefined}
                aria-current={focused || undefined}
                aria-controls={shown ? `pane-${session.id}` : undefined}
                aria-label={chipLabel(chip) + (session.ended ? ", ended" : "")}
                tabIndex={index === tabStop ? 0 : -1}
                onClick={() => onActivate(session.id)}
                onKeyDown={(event) => {
                  const next = nextTabIndex(event.key, index, tabs.length);
                  if (next === null) return;
                  event.preventDefault();
                  chips.current[next]?.focus();
                }}
                data-testid="session-chip"
                data-session-id={session.id}
              >
                {running && <i aria-hidden="true" />}
                {session.ordinal}
              </button>
            );
          })}
          {pendingOrdinal !== null && (
            <button
              ref={(element) => {
                chips.current[tabs.length] = element;
              }}
              type="button"
              className="chip"
              data-pending
              aria-current={pendingFocused || undefined}
              aria-label={`Session ${pendingOrdinal}, starting`}
              tabIndex={-1}
              disabled
            >
              {pendingOrdinal}
            </button>
          )}
        </div>
        <button
          type="button"
          className="chips-more"
          data-edge="end"
          aria-hidden="true"
          tabIndex={-1}
          hidden={!edges.end}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => page(1)}
        >
          ›
        </button>
      </div>
      {picker && (
        <div className="session-picker-wrap">
          <span aria-hidden="true">All ▾</span>
          <select
            className="session-picker"
            aria-label="All sessions"
            data-testid="session-picker"
            value={pendingFocused ? PENDING_SESSION : (selected?.id ?? "")}
            onChange={(event) => onActivate(event.currentTarget.value)}
          >
            {sessions.map((session) => {
              const { ordinal, turns, running, caught, unseen } = state(session);
              return (
                <option key={session.id} value={session.id}>
                  {[
                    `Session ${ordinal}`,
                    session.ended && "ended",
                    caught && "caught",
                    running && "running",
                    !session.ended && !caught && !running && "idle",
                    `${turns} ${turns === 1 ? "turn" : "turns"}`,
                    unseen && "new turns",
                  ]
                    .filter(Boolean)
                    .join(", ")}
                </option>
              );
            })}
            {pendingOrdinal !== null && (
              <option value={PENDING_SESSION} disabled>
                Session {pendingOrdinal}, starting
              </option>
            )}
          </select>
        </div>
      )}
      {onCreate && (
        <button
          type="button"
          className="session-add"
          aria-label={creating ? "Adding session" : "Add session"}
          // At the limit the click still reaches the play UI, which shows the reason.
          onClick={creating ? undefined : onCreate}
          title={limitReason ?? undefined}
          // Not natively disabled while busy or at the limit, so keyboard focus stays on it.
          aria-disabled={creating || !!limitReason || undefined}
          aria-busy={creating || undefined}
          data-testid="session-add"
          data-state={creating || limitReason ? "unavailable" : "available"}
        >
          +<span className="add-label"> Add session</span>
        </button>
      )}
    </div>
  );
}
