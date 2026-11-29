import type { GameStatus, OpenRun } from "@/lib/types";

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

// The status that decides whether a run may be continued automatically. The run on screen has its
// own; any other run is active only while the open runs list it and its time has not run out.
export function runStatusFor(
  runId: string,
  shown: { id: string; status: GameStatus } | null,
  runs: readonly OpenRun[],
  now: number,
): GameStatus {
  if (shown?.id === runId) return shown.status;
  const run = runs.find((item) => item.id === runId);
  return run?.status === "active" && run.endsAt !== null && Date.parse(run.endsAt) > now
    ? "active"
    : "ended";
}
