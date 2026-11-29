import type { OpenRun } from "@/lib/types";

// The server's refusals (lib/games.ts, refuseStart), so the button explains one without a request.
export const UNUSED_RUN_TEXT = "You already have an unused run. Send it an instruction first.";
const capText = (open: number) =>
  `You have ${open} ${open === 1 ? "run" : "runs"} open. End one or let it finish before starting another.`;

export type NewRunBlock = { kind: "unused" | "cap"; text: string };

// Why a new run is refused, in the server's order. Null when it would be
// admitted or the limit is unknown: the server still decides.
export function newRunBlock(
  runs: readonly OpenRun[],
  limit: number | undefined,
): NewRunBlock | null {
  if (runs.some((run) => !run.used)) return { kind: "unused", text: UNUSED_RUN_TEXT };
  if (limit !== undefined && runs.length >= limit)
    return { kind: "cap", text: capText(runs.length) };
  return null;
}

// The run on screen counts as used once the page has sent it an instruction, before a read says so.
export function markUsed(runs: readonly OpenRun[], usedId: string | null): OpenRun[] {
  return runs.map((run) => (run.id === usedId ? { ...run, used: true } : run));
}

// The switcher's tabs, oldest first and numbered from 1 in that order. One open run needs no
// switching, unless the run on screen is another one: then its tab is the way to that run.
export function switcherTabs(runs: readonly OpenRun[], currentId: string | null) {
  const onScreen = runs.some((run) => run.id === currentId);
  if (runs.length < 2 && (onScreen || !runs.length)) return [];
  return runs
    .toReversed()
    .map((run, index) => ({ run, number: index + 1, current: run.id === currentId }));
}
