import {
  RUN_ID,
  TICKET_LIMIT,
  ticketOutcome,
  type OpenRun,
  type PublicGame,
  type TicketOutcome,
} from "@/lib/types";

export { TICKET_LIMIT };
import { newRunBlock, type NewRunBlock } from "@/app/open-runs";

// The rack keeps the ids of the runs it has shown, so an ended run stays as a ticket until the
// player closes it. The list lives in the browser's storage, one list for each account.

export type TicketState = "starting" | "new" | "grading" | "working" | "waiting" | TicketOutcome;

export const ticketsKey = (userId: string) => `tripwire.run-tickets.${userId}`;

// Only a list of run ids counts. Anything else is bad data and reads as empty.
export function parseTickets(raw: string | null): string[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const ids = parsed.filter((id): id is string => typeof id === "string" && RUN_ID.test(id));
  return [...new Set(ids)].slice(0, TICKET_LIMIT);
}

type Store = Pick<Storage, "getItem" | "setItem">;

// Storage can be missing, full or blocked. The rack then lasts only as long as the page.
export function loadTickets(storage: Store, userId: string): string[] {
  try {
    return parseTickets(storage.getItem(ticketsKey(userId)));
  } catch (error) {
    console.warn("The run tickets could not be read.", error);
    return [];
  }
}

export function saveTickets(storage: Store, userId: string, ids: readonly string[]) {
  try {
    storage.setItem(ticketsKey(userId), JSON.stringify(ids));
  } catch (error) {
    console.warn("The run tickets could not be saved.", error);
  }
}

// The kept order comes first. Open runs it lacks follow, oldest first, so a new run lands on the
// right. Past the limit the oldest ended tickets go, never an open run.
export function mergeTickets(kept: readonly string[], openRuns: readonly OpenRun[]): string[] {
  const open = new Set(openRuns.map((run) => run.id));
  const ids = [...new Set(kept)];
  for (const run of openRuns.toReversed()) if (!ids.includes(run.id)) ids.push(run.id);
  let excess = ids.length - TICKET_LIMIT;
  return ids.filter((id) => open.has(id) || excess-- <= 0);
}

export const closeTicket = (ids: readonly string[], id: string) =>
  ids.filter((item) => item !== id);

// The run's own state decides its ticket, in this order. A run no open run lists is over: it
// shows the outcome the server gave it, and an ended run when the server has not.
export function ticketState(
  run: OpenRun | undefined,
  working: boolean,
  outcome?: TicketOutcome,
): TicketState {
  if (!run) return outcome ?? "ended";
  if (run.status === "creating") return "starting";
  if (run.gradingSoon) return "grading";
  if (working || run.responding) return "working";
  if (!run.used) return "new";
  return "waiting";
}

// The ticket outcome of the run on screen, from the page's own copy, so a run that just left the
// open runs never shows as ended on its way to review or a result.
export function shownOutcome(
  shown: Pick<PublicGame, "id" | "status" | "timedOut"> | null,
): { id: string; state: TicketOutcome } | null {
  if (!shown || shown.status === "active" || shown.status === "creating") return null;
  return { id: shown.id, state: ticketOutcome(shown.status, shown.timedOut) };
}

// The read of the open runs that also asks for the outcome of every kept ticket. The server leaves
// out the ids that are open, so no page need know which they are.
export const ticketsUrl = (ids: readonly string[]) =>
  ids.length ? `/api/games?tickets=${ids.join(",")}` : "/api/games";

// The outcomes after an answer to a read that asked about `asked`: each asked id takes the answer,
// or none when the server left it out, which is an ended run. Without `tickets` nothing is known to
// have changed.
export function mergeOutcomes(
  current: ReadonlyMap<string, TicketOutcome>,
  asked: readonly string[],
  tickets: readonly { id: string; state: TicketOutcome }[] | undefined,
): ReadonlyMap<string, TicketOutcome> {
  if (!tickets) return current;
  const next = new Map(current);
  for (const id of asked) next.delete(id);
  for (const { id, state } of tickets) next.set(id, state);
  return next;
}

type LiveRun = {
  id: string;
  status: string;
  endsAt: string | null;
  runMinutes: number | null;
  endBlockedByGrading?: boolean;
  budgetMicrodollars: number;
  spentMicrodollars: number;
  reservedMicrodollars: number;
};

// The open runs as the rack sees them. The run on screen is the page's own answer: while it is
// active and no read lists it yet, it is added, and once it is over, a read that still lists it is
// not believed.
export function ticketRuns(
  openRuns: readonly OpenRun[],
  live: LiveRun | null,
  started: boolean,
): OpenRun[] {
  if (!live) return [...openRuns];
  const isOpen = live.status === "active" || live.status === "creating";
  const others = openRuns.filter((run) => run.id !== live.id);
  if (!isOpen) return others;
  const budgetLeftMicrodollars = Math.max(
    0,
    live.budgetMicrodollars - live.spentMicrodollars - live.reservedMicrodollars,
  );
  if (openRuns.some((run) => run.id === live.id))
    return openRuns.map((run) => (run.id === live.id ? { ...run, budgetLeftMicrodollars } : run));
  const ends = live.endsAt ? Date.parse(live.endsAt) : null;
  const createdAt = new Date(
    ends !== null && live.runMinutes !== null ? ends - live.runMinutes * 60_000 : Date.now(),
  ).toISOString();
  return [
    {
      id: live.id,
      status: live.status as OpenRun["status"],
      createdAt,
      endsAt: live.endsAt,
      used: started,
      responding: false,
      gradingSoon: live.endBlockedByGrading ?? false,
      budgetLeftMicrodollars,
    },
    ...others,
  ];
}

// What the rack shows and whether another run may start, from the same list, so the count of open
// runs and the start control cannot disagree.
export function rackState(
  openRuns: readonly OpenRun[],
  live: LiveRun | null,
  started: boolean,
  limit: number | undefined,
): { runs: OpenRun[]; block: NewRunBlock | null } {
  const runs = ticketRuns(openRuns, live, started);
  return { runs, block: newRunBlock(runs, limit) };
}
