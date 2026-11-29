import type { OpenRun } from "@/lib/types";
import { newRunBlock, type NewRunBlock } from "@/app/open-runs";

// The rack keeps the ids of the runs it has shown, so an ended run stays as a ticket until the
// player closes it. The list lives in the browser's storage, one list for each account.
export const TICKET_LIMIT = 20;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TicketState = "starting" | "new" | "working" | "waiting" | "ended";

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

// The run's own state decides its ticket. A run no open run lists has ended.
export function ticketState(run: OpenRun | undefined, working: boolean): TicketState {
  if (!run) return "ended";
  if (run.status === "creating") return "starting";
  if (!run.used) return "new";
  return working || run.responding ? "working" : "waiting";
}

type LiveRun = { id: string; status: string; endsAt: string | null; runMinutes: number | null };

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
  if (openRuns.some((run) => run.id === live.id)) return [...openRuns];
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
