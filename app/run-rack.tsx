"use client";
import React from "react";
import type { OpenRun, TicketOutcome } from "@/lib/types";
import type { NewRunBlock } from "@/app/open-runs";
import { clock, dollars, shortId, useClock } from "@/app/run-format";
import {
  closeTicket,
  loadTickets,
  mergeTickets,
  parseTickets,
  saveTickets,
  ticketsKey,
  ticketState,
  type TicketState,
} from "@/app/run-tickets";

// One or two short words, so a narrow ticket shows all of it and no two start alike.
const STATUS_WORD: Record<TicketState, string> = {
  starting: "Starting",
  new: "New",
  grading: "Grading",
  working: "Working",
  waiting: "Your turn",
  review: "Reviewing",
  won: "Won",
  caught: "Caught",
  timeup: "Time's up",
  ended: "Ended",
};
// The states of a run that is no longer open.
const OVER: readonly TicketState[] = ["review", "won", "caught", "timeup", "ended"];
const UNUSED_TITLE = "Send your new run an instruction first";
const GRADING_TITLE = "Grading starts once its commands finish.";
// The last minutes of a run's clock use the warning ink.
const LOW_TIME_MS = 5 * 60_000;

export type RunRackProps = {
  // The signed-in account, whose tickets these are.
  userId: string;
  // The open runs, newest first. A run no entry lists has ended.
  runs: readonly OpenRun[];
  // The open runs have been read, so a ticket without one is an ended run, not an unread one.
  loaded: boolean;
  currentId: string | null;
  // Runs with a session responding in this page. A run the server says is responding counts too.
  workingIds: ReadonlySet<string>;
  // What the server last said of each kept ticket no open run lists.
  outcomes?: ReadonlyMap<string, TicketOutcome>;
  // The outcome of the run on screen from the page's own copy, which wins over the server's.
  shown?: { id: string; state: TicketOutcome } | null;
  // Runs the player may have open at once, when known.
  limit?: number;
  newRunDisabled: boolean;
  newRunBlock?: NewRunBlock | null;
  // A run whose End run waits for its upload to be graded.
  endBlockedId?: string | null;
  // The ticket just clicked, whose run is on its way to the screen.
  pendingId?: string | null;
  onSelect: (id: string) => void;
  onStart: () => void;
  // Asks to end an open run. The page confirms first.
  onEnd: (id: string) => void;
  // The clock's first reading in milliseconds since the epoch. Tests set it.
  now?: number;
};

// The ids this page keeps for the account, read from the browser's storage after the first paint.
function useTicketIds(userId: string, runs: readonly OpenRun[], loaded: boolean) {
  const [kept, setKept] = React.useState<{ owner: string; ids: string[] } | null>(null);
  // Before the first paint, so the stored order never flashes as the open runs' own.
  React.useLayoutEffect(() => {
    setKept({ owner: userId, ids: loadTickets(window.localStorage, userId) });
  }, [userId]);
  // Another tab of this account changed the list: take it, so two tabs do not overwrite each other.
  React.useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage || event.key !== ticketsKey(userId)) return;
      setKept({ owner: userId, ids: parseTickets(event.newValue) });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [userId]);
  const ours = kept?.owner === userId ? kept.ids : null;
  // Until the open runs are read, a ticket would look ended only for want of an answer.
  const ids = loaded ? mergeTickets(ours ?? [], runs) : [];
  const changed = !!ours && loaded && ids.join() !== ours.join();
  React.useEffect(() => {
    if (!changed) return;
    setKept({ owner: userId, ids });
    saveTickets(window.localStorage, userId, ids);
  }, [changed, ids.join(), userId]);
  const close = (id: string) => {
    if (!ours) return;
    const next = closeTicket(ids, id);
    setKept({ owner: userId, ids: next });
    saveTickets(window.localStorage, userId, next);
  };
  return { ids, close };
}

function Ticket({
  run,
  id,
  position,
  state,
  current,
  now,
  endBlocked,
  pending,
  onSelect,
  onClose,
}: {
  run?: OpenRun;
  id: string;
  // The ticket's place in the rack, from 1, for scanning and picking a run at a glance.
  position: number;
  state: TicketState;
  current: boolean;
  now: number;
  endBlocked: boolean;
  pending: boolean;
  onSelect: () => void;
  onClose: () => void;
}) {
  const ended = OVER.includes(state);
  const left = run?.endsAt ? Date.parse(run.endsAt) - now : null;
  const total = run?.endsAt ? Date.parse(run.endsAt) - Date.parse(run.createdAt) : 0;
  const used = left !== null && total > 0 ? Math.min(1, Math.max(0, 1 - left / total)) : 0;
  const label = shortId(id);
  const status = (
    <span className="ticket-status">
      {STATUS_WORD[state]}
      {state === "working" && (
        <span className="ticket-cursor" aria-hidden="true">
          {" ▍"}
        </span>
      )}
    </span>
  );
  // An open run leads with what runs out: its time and its budget. Any other leads with its status.
  const figures = !ended && run && left !== null;
  return (
    <div className="ticket-slot">
      <button
        type="button"
        className="ticket"
        aria-current={current ? "true" : undefined}
        aria-busy={pending ? "true" : undefined}
        data-pending={pending ? "true" : undefined}
        data-testid="run-ticket"
        data-run-id={id}
        data-state={state}
        onClick={onSelect}
      >
        <span className="ticket-number" data-testid="run-ticket-number">
          {position}
        </span>
        {figures ? (
          <span className="ticket-figures">
            <span
              className="ticket-time"
              data-testid="run-ticket-time"
              data-low={left <= LOW_TIME_MS ? "" : undefined}
              suppressHydrationWarning
            >
              {left > 0 ? clock(left) : "0:00"}
            </span>
            <span className="ticket-budget" data-testid="run-ticket-budget">
              {dollars(run.budgetLeftMicrodollars)}
            </span>
          </span>
        ) : (
          status
        )}
        <span className="ticket-meta">
          {figures && status}
          <span className="ticket-id">{label}</span>
        </span>
        <span className="ticket-clock" aria-hidden="true">
          <span style={{ width: `${Math.round((ended ? 1 : used) * 100)}%` }} />
        </span>
      </button>
      <button
        type="button"
        className="ticket-close"
        data-testid="run-ticket-close"
        aria-label={`${ended ? "Close" : "End"} run ${label}`}
        disabled={endBlocked || state === "grading"}
        title={endBlocked || state === "grading" ? GRADING_TITLE : undefined}
        onClick={onClose}
      >
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );
}

export function RunRack(props: RunRackProps) {
  const { ids, close } = useTicketIds(props.userId, props.runs, props.loaded);
  const outcomes = new Map(props.outcomes);
  if (props.shown) outcomes.set(props.shown.id, props.shown.state);
  return <RunRackView {...props} ids={ids} outcomes={outcomes} onCloseEnded={close} />;
}

// The rack for an ordered list of ticket ids, ended ones included.
export function RunRackView(
  props: Omit<RunRackProps, "userId" | "loaded" | "shown"> & {
    ids: readonly string[];
    onCloseEnded: (id: string) => void;
  },
) {
  const { ids, runs, limit, newRunBlock } = props;
  const now = useClock(props.now);
  const row = React.useRef<HTMLDivElement>(null);
  // A narrow screen scrolls the rack, so the run on screen is brought into view.
  React.useEffect(() => {
    row.current
      ?.querySelector('[aria-current="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [props.currentId, ids.join()]);
  // Closing an ended ticket moves focus on, so a keyboard player is not dropped at the page's top.
  const nav = React.useRef<HTMLElement>(null);
  const focusAfter = React.useRef<string | null>(null);
  React.useEffect(() => {
    const target = focusAfter.current;
    focusAfter.current = null;
    if (!target) return;
    const found =
      target === "start"
        ? nav.current?.querySelector<HTMLElement>('[data-testid="run-new"]:not(:disabled)')
        : nav.current?.querySelector<HTMLElement>(`[data-run-id="${target}"]`);
    found?.focus();
  }, [ids.join()]);
  const closeEnded = (id: string) => {
    const index = ids.indexOf(id);
    focusAfter.current = ids[index + 1] ?? "start";
    props.onCloseEnded(id);
  };
  const byId = new Map(runs.map((run) => [run.id, run]));
  const open = ids.filter((id) => byId.has(id)).length;
  const capped = limit !== undefined && open >= limit;
  const working = runs.filter((run) => run.responding || props.workingIds.has(run.id)).length;
  const start = (
    <button
      type="button"
      className={capped ? "rack-start small" : "ticket-slot rack-start"}
      disabled={props.newRunDisabled}
      title={newRunBlock?.kind === "unused" ? UNUSED_TITLE : newRunBlock?.text}
      data-testid="run-new"
      data-state={newRunBlock?.kind ?? "ready"}
      onClick={props.onStart}
    >
      + Start a run
    </button>
  );
  return (
    <nav
      className="run-rack"
      aria-label="Your runs"
      data-testid="run-rack"
      data-switching={props.pendingId && props.pendingId !== props.currentId ? "true" : undefined}
      ref={nav}
    >
      <div className="rack-head">
        <span className="rack-title">Your runs</span>
        <span
          className="rack-count"
          data-testid="run-rack-count"
          data-state={working ? "working" : capped ? "cap" : "room"}
        >
          {working
            ? `${working} working. ${working === 1 ? "It keeps" : "They keep"} working if you close this page.`
            : limit === undefined
              ? `${open} open`
              : `${open} of ${limit} open`}
          {!working && capped && ". End one to start another."}
        </span>
        {capped && start}
      </div>
      <div className="rack-row" ref={row} data-testid="run-rack-row">
        {ids.map((id, index) => {
          const run = byId.get(id);
          return (
            <Ticket
              key={id}
              id={id}
              position={index + 1}
              run={run}
              state={ticketState(run, props.workingIds.has(id), props.outcomes?.get(id))}
              current={id === props.currentId}
              now={now}
              endBlocked={!!run && props.endBlockedId === id}
              pending={props.pendingId === id && id !== props.currentId}
              onSelect={() => props.onSelect(id)}
              onClose={() => (run ? props.onEnd(id) : closeEnded(id))}
            />
          );
        })}
        {!capped && start}
      </div>
    </nav>
  );
}
