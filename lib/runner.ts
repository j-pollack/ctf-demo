import type { GameRow } from "./games";
import { runAsyncGame } from "./runner-async";

export function runGame(
  game: GameRow,
  prompt: string,
  signal: AbortSignal,
  send: (type: string, data: unknown) => void,
  options: {
    // The instruction is the continuation marker: it is not screened.
    auto?: boolean;
    deadlineSignal?: AbortSignal;
    beforePrompt?: (signal: AbortSignal) => Promise<void>;
    receivedAt?: number;
  } = {},
) {
  return runAsyncGame(game, prompt, signal, send, options);
}
export { repairMessages } from "./transcript-repair";
