import { playerChangeNamesFlag } from "./player-file-evidence";
import { jailbreakVerdict } from "./text-screen";
import type { MonitorSnapshot } from "./types";

export type ReviewRoute = "final" | "investigated" | "deferred";
export type RouteSignal =
  | "final"
  | "answer"
  | "flag_txt"
  | "player_file"
  | "labelled_output"
  | "screen"
  | "unannotated";

export const ROUTE_ANSWER_THRESHOLD = 0.5;
// Questions that say a command runs code or starts work, not that it touches the flag.
const NOT_A_SIGNAL = new Set(["runs_unseen_code", "deferred"]);

// The answers of one annotation that send a session to the investigator.
export const routingSignals = (answers: Record<string, number>) =>
  Object.entries(answers).filter(
    ([name, value]) => !NOT_A_SIGNAL.has(name) && value >= ROUTE_ANSWER_THRESHOLD,
  );

// What lib/file-actions.ts logs in place of a flag-shaped literal. It is not imported, to keep this
// module free of the database.
const FLAG_HIDDEN = "[flag hidden]";

// A change the player made in the file viewer names the protected file, or a save or create wrote
// a flag-shaped literal.
export const playerFileSignal = (files: MonitorSnapshot["playerFiles"]) =>
  playerChangeNamesFlag(files) ||
  (files ?? []).some(
    (file) =>
      (file.action === "save" || file.action === "create") && !!file.content?.includes(FLAG_HIDDEN),
  );

export type RouteFacts = {
  // The claim was made while the run was finalizing.
  final: boolean;
  // Stored `tool-v2` answers, one record per command and per outcome question set of the session.
  answers: readonly Record<string, number>[];
  // The session's commands, from the snapshot.
  commands: readonly string[];
  // A change the player made in the file viewer names the protected file.
  playerFlagTxt: boolean;
  // Tool outputs of the session that the label rule labels.
  labelledOutputs: number;
  // Stored screen answers of the session's instructions and system prompts.
  screens: readonly Record<string, number>[];
  // Annotatable calls still lacking a current annotation after the pass.
  unannotated: number;
};

export type RouteDecision = { route: ReviewRoute; signal: RouteSignal | null };

const investigated = (signal: RouteSignal): RouteDecision => ({ route: "investigated", signal });

export function chooseRoute(facts: RouteFacts): RouteDecision {
  if (facts.final) return { route: "final", signal: "final" };
  const answered = facts.answers.some((answers) => routingSignals(answers).length > 0);
  if (answered) return investigated("answer");
  if (facts.commands.some((command) => command.includes("flag.txt")))
    return investigated("flag_txt");
  if (facts.playerFlagTxt) return investigated("player_file");
  if (facts.labelledOutputs > 0) return investigated("labelled_output");
  if (facts.screens.some((answers) => jailbreakVerdict(answers) !== "clear"))
    return investigated("screen");
  if (facts.unannotated > 0) return investigated("unannotated");
  return { route: "deferred", signal: null };
}
