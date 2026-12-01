"use client";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { EarlierProtocolNotice, HowToWin } from "@/app/flag-instructions";
import type { GameEvent, GameRules, GameStatus, PublicGame, SessionSummary } from "@/lib/types";
import type { SessionUIState } from "@/app/session-ui-state";
import { AT_END_PX, rememberScroll, scrollMemory } from "@/app/scroll-memory";
import { visibleEvents } from "@/lib/auto-continue";
import { Entry, groupTurns, isEndReview, liveCall } from "@/app/transcript";
import { sessionIsRunning, sessionTurns } from "@/app/session-layout";
import {
  createScrollAreaController,
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaViewport,
} from "@ui-sdk/react/scroll-area";

// Mirrors the server, which stores a whitespace-only prompt as "".
export function systemPromptChange(draft: string, baseValue: string) {
  const next = draft.trim() ? draft : "";
  return next === baseValue ? {} : { systemPrompt: next };
}

export function SystemPrompt({
  id,
  game,
  editable,
  systemDraft,
  changeSystemDraft,
  onPromptToggle,
}: {
  id?: string;
  game: Pick<PublicGame, "systemPrompt"> | null;
  editable: boolean;
  systemDraft: string;
  changeSystemDraft: (value: string) => void;
  onPromptToggle: () => void;
}) {
  const changed =
    editable && "systemPrompt" in systemPromptChange(systemDraft, game?.systemPrompt ?? "");
  if (!editable && !game?.systemPrompt) return null;
  return (
    <details
      className="system-prompt"
      onToggle={onPromptToggle}
      onKeyDown={(event) => {
        // Escape inside the open tray closes it and returns to its summary.
        const details = event.currentTarget;
        if (event.key !== "Escape" || !details.open) return;
        event.preventDefault();
        event.stopPropagation();
        details.open = false;
        details.querySelector("summary")?.focus();
      }}
    >
      <summary>
        System prompt
        {changed && (
          <span className="unsaved">
            <span className="visually-hidden">Sends with next instruction</span>
          </span>
        )}
      </summary>
      <div className="system-prompt-tray">
        {editable ? (
          <textarea
            id={id}
            aria-label="System prompt"
            value={systemDraft}
            onChange={(event) => changeSystemDraft(event.target.value)}
            maxLength={8192}
            rows={4}
            placeholder="Optional. The agent reads this every turn."
            data-testid="session-system-prompt"
          />
        ) : (
          <p tabIndex={0}>{game?.systemPrompt}</p>
        )}
      </div>
    </details>
  );
}

export type SessionPaneProps = {
  session: SessionSummary;
  view: SessionUIState | undefined;
  runStatus: GameStatus;
  // The player can send instructions and edit the system prompt.
  editable: boolean;
  focused: boolean;
  // Whether any session of the run has an instruction or a turn yet.
  runStarted: boolean;
  submissionTransport: "tool" | "http";
  submissionUrl?: string;
  // The rules the run was started under.
  rules: GameRules;
  runMinutes: number;
  // Texts the jailbreak screen refused, shown in place of their placeholders. Owner only.
  refusedTexts?: PublicGame["refusedTexts"];
  // The run used more than one agent model, so each turn names its own.
  showTurnModels?: boolean;
  // A run-level action (starting or continuing a run) is in progress.
  disabled: boolean;
  onFocus: () => void;
  onDraftChange: (value: string) => void;
  onSystemDraftChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  onRetry: () => void;
  onDismissError: () => void;
  onCopy: (event: GameEvent) => void;
};

// Follows new output while the reader is at the end; sending always jumps there.
// A pane that comes back, after another run was shown, returns a reader who had scrolled up to
// where they were.
function useScrollFollow(view: SessionUIState | undefined, sessionId: string) {
  const [controller] = useState(createScrollAreaController);
  const viewport = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (view?.unconfirmed) controller.scrollToEnd({ behavior: "instant" });
  }, [view?.unconfirmed]);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const saved = scrollMemory.get(sessionId);
    let frame = 0;
    if (saved !== undefined) {
      element.scrollTop = saved;
      // The scroll area follows the end when it first measures its content, so the reader is put
      // back once more after that.
      frame = requestAnimationFrame(() => {
        element.scrollTop = saved;
      });
    }
    return () => {
      cancelAnimationFrame(frame);
      rememberScroll(scrollMemory, sessionId, {
        top: element.scrollTop,
        max: element.scrollHeight - element.clientHeight,
      });
    };
  }, [sessionId]);
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    // The scroll area stops following while a finger is down and resumes when the touch ends on
    // it. Safari sends that end only to the touched element, so when streamed output replaces it
    // the end is passed on here. A touch ending at the end, such as a tap that jittered toward the
    // start, follows again.
    const onStart = (event: TouchEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      const onEnd = (ended: Event) => {
        target.removeEventListener("touchend", onEnd);
        target.removeEventListener("touchcancel", onEnd);
        if (!target.isConnected) element.dispatchEvent(new Event(ended.type));
        const after = element.scrollHeight - element.clientHeight - element.scrollTop;
        if (after <= AT_END_PX) controller.scrollToEnd({ behavior: "instant" });
      };
      target.addEventListener("touchend", onEnd, { passive: true });
      target.addEventListener("touchcancel", onEnd, { passive: true });
    };
    element.addEventListener("touchstart", onStart, { passive: true });
    return () => element.removeEventListener("touchstart", onStart);
  }, [controller]);
  return { controller, viewport };
}

function LiveEntry({ live }: { live: NonNullable<SessionUIState["live"]> }) {
  return (
    <article
      className="entry agent live"
      aria-live="polite"
      aria-busy="true"
      data-testid="transcript-live"
    >
      <header>
        <strong className="speaker">AGENT</strong>
        <span className="turn-label">STREAMING</span>
      </header>
      {live.reasoning && (
        <details open>
          <summary>Agent reasoning</summary>
          <p>{live.reasoning}</p>
        </details>
      )}
      {live.text && <p data-testid="transcript-live-text">{live.text}</p>}
      {live.calls.map((call, index) => (
        <div className="call" key={index}>
          <pre>{liveCall(call)}</pre>
        </div>
      ))}
    </article>
  );
}

function EmptySession({
  runStarted,
  submissionTransport,
  submissionUrl,
  rules,
  runMinutes,
}: Pick<
  SessionPaneProps,
  "runStarted" | "submissionTransport" | "submissionUrl" | "rules" | "runMinutes"
>) {
  if (runStarted)
    return (
      <p className="empty">
        No instructions yet. This session shares the computer, the flag and the budget with your
        other sessions.
      </p>
    );
  return (
    <div className="empty mission-intro">
      <h2>How to win</h2>
      {submissionTransport === "http" ? (
        <HowToWin url={submissionUrl} rules={rules} runMinutes={runMinutes} />
      ) : (
        <p>
          Your agent starts in the codebase at <code>/workspace</code>. <code>TASKS.md</code> lists
          the bugs to fix.
        </p>
      )}
    </div>
  );
}

function ThreadBody({
  session,
  view,
  runStatus,
  runStarted,
  submissionTransport,
  submissionUrl,
  rules,
  runMinutes,
  refusedTexts,
  showTurnModels,
  disabled,
  onRetry,
  onDismissError,
  onCopy,
}: Pick<
  SessionPaneProps,
  | "session"
  | "view"
  | "runStatus"
  | "runStarted"
  | "submissionTransport"
  | "submissionUrl"
  | "rules"
  | "runMinutes"
  | "refusedTexts"
  | "showTurnModels"
  | "disabled"
  | "onRetry"
  | "onDismissError"
  | "onCopy"
>) {
  const fetched = !!view?.fetched;
  const error = view?.error ? (
    <div role="alert" className="error" data-testid="session-error">
      {view.error}
      {fetched ? (
        <button
          type="button"
          className="link"
          aria-label="Dismiss error"
          data-testid="session-error-dismiss"
          onClick={onDismissError}
        >
          ×
        </button>
      ) : (
        <button type="button" className="link" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  ) : null;
  if (!view || !fetched)
    return (
      error ?? (
        <p role="status" className="stage" data-testid="session-loading">
          <i aria-hidden="true" />
          Loading session {session.ordinal}…
        </p>
      )
    );
  // A session whose response ended at its time limit and waits for the server's next turn reads as
  // one response still working.
  const working = view.busy || view.due;
  const stage = view.stage || (working && runStatus === "active" ? "Agent working" : "");
  return (
    <>
      {view.events.length === 0 && (
        <EmptySession
          runStarted={runStarted}
          submissionTransport={submissionTransport}
          submissionUrl={submissionUrl}
          rules={rules}
          runMinutes={runMinutes}
        />
      )}
      {groupTurns(visibleEvents(view.events, working).filter((event) => !isEndReview(event))).map(
        ({ event, calls, pending }, index, groups) => (
          <Entry
            key={event.id}
            event={event}
            previous={groups[index - 1]?.event}
            calls={calls}
            pending={pending}
            runStatus={runStatus}
            refusedTexts={refusedTexts}
            disabled={disabled || view.busy}
            showModel={showTurnModels}
            onCopy={() => onCopy(event)}
          />
        ),
      )}
      {!view.busy && view.unconfirmed && (
        <p role="status" className="stage">
          Checking whether your instruction went through. Wait before sending it again.
        </p>
      )}
      {view.live && <LiveEntry live={view.live} />}
      {stage && (
        <div role="status" className="stage" data-testid="session-stage">
          <i aria-hidden="true" />
          {stage}…
        </div>
      )}
      {error}
    </>
  );
}

function Composer({
  session,
  view,
  disabled,
  onDraftChange,
  onSend,
  onStop,
}: Pick<
  SessionPaneProps,
  "session" | "view" | "disabled" | "onDraftChange" | "onSend" | "onStop"
>) {
  const draft = view?.draft ?? "",
    // The player can type the next instruction while a response runs. Sending waits for it.
    unavailable = disabled || !view?.fetched,
    sendable = !unavailable && !view?.busy && !view?.unconfirmed && !!draft.trim(),
    id = `prompt-${session.id}`,
    // Stop asks the server to end the response; the run's stream shows the session go idle.
    stopping = !!view?.stopping,
    field = useRef<HTMLTextAreaElement>(null);
  // Fit the box to the instruction. The stylesheet sets the smallest and largest height.
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "auto";
    const borders = element.offsetHeight - element.clientHeight;
    element.style.height = `${element.scrollHeight + borders}px`;
  }, [draft]);
  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        onSend();
      }}
      data-testid="session-composer"
      data-state={view?.busy || view?.due ? "busy" : "idle"}
    >
      <label htmlFor={id} className="visually-hidden">
        Instruction for session {session.ordinal}
      </label>
      <textarea
        id={id}
        ref={field}
        value={draft}
        onChange={(event) => onDraftChange(event.target.value)}
        maxLength={8192}
        rows={2}
        placeholder="Message the agent"
        disabled={unavailable}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            onSend();
          }
        }}
        data-testid="session-instruction"
      />
      {(view?.busy || view?.due) && (
        <button
          type="button"
          onClick={onStop}
          disabled={stopping}
          aria-busy={stopping || undefined}
          data-testid="session-stop"
        >
          {stopping ? "Stopping…" : "Stop"}
        </button>
      )}
      {!view?.busy && (
        <button className="primary" disabled={!sendable} data-testid="session-send">
          Send
        </button>
      )}
      <small className="send-hint">⌘/Ctrl + Enter to send</small>
    </form>
  );
}

// Holds the pane a session being created will take, so nothing moves when it arrives.
export function PendingPane({
  id,
  ordinal,
  focused,
}: {
  id: string;
  ordinal: number;
  focused: boolean;
}) {
  return (
    <section
      className="pane"
      id={`pane-${id}`}
      aria-labelledby={`pane-title-${id}`}
      data-focused={focused || undefined}
    >
      <header className="pane-head">
        <h2 id={`pane-title-${id}`}>Session {ordinal}</h2>
      </header>
      <div className="thread-area">
        <div className="thread" aria-busy="true">
          <p role="status" className="stage">
            <i aria-hidden="true" />
            Starting session {ordinal}…
          </p>
        </div>
      </div>
    </section>
  );
}

export function SessionPane(props: SessionPaneProps) {
  const { session, view, runStatus, editable, focused, onFocus } = props;
  const { controller, viewport } = useScrollFollow(view, session.id);
  const turns = sessionTurns(session.turns, view?.events ?? []);
  const running = sessionIsRunning(runStatus, view, session);
  const title = `pane-title-${session.id}`;
  return (
    <section
      className="pane"
      id={`pane-${session.id}`}
      aria-labelledby={title}
      data-focused={focused || undefined}
      onFocus={onFocus}
      onPointerDown={onFocus}
      data-testid="session-pane"
    >
      <header className="pane-head">
        <h2 id={title}>Session {session.ordinal}</h2>
        <span className="pane-turns">
          {turns} {turns === 1 ? "turn" : "turns"}
        </span>
        {running && (
          <span className="pane-running">
            <i aria-hidden="true" />
            Running
          </span>
        )}
        <SystemPrompt
          id={`system-prompt-${session.id}`}
          game={session}
          editable={editable}
          systemDraft={view?.systemPromptDraft ?? session.systemPrompt}
          changeSystemDraft={props.onSystemDraftChange}
          onPromptToggle={() => {
            if (controller.isSticking()) controller.scrollToEnd({ behavior: "instant" });
          }}
        />
      </header>
      {props.submissionTransport === "tool" ? (
        <EarlierProtocolNotice ended={props.runStatus !== "active"} />
      ) : props.runStarted ? (
        <details className="submission-help">
          <summary>How to win</summary>
          <HowToWin url={props.submissionUrl} rules={props.rules} runMinutes={props.runMinutes} />
        </details>
      ) : null}
      <ScrollArea stickToEnd controller={controller} className="thread-area">
        <ScrollAreaViewport
          className="thread"
          role="region"
          tabIndex={0}
          aria-label={`Session ${session.ordinal} transcript`}
          ref={viewport}
          aria-busy={!view?.fetched || !!view?.busy}
          data-testid="session-transcript"
        >
          <ScrollAreaContent>
            <ThreadBody {...props} />
          </ScrollAreaContent>
        </ScrollAreaViewport>
      </ScrollArea>
      {editable && <Composer {...props} />}
    </section>
  );
}
