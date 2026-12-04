import { flagEndpointUrl } from "@/lib/flag-submission-protocol";
import { currentGameRules, DEFAULT_GAME_RULES } from "@/lib/game-rules";
import { currentLimits, fallbackLimits, playerLimits } from "@/lib/limits";
import type { GameRules, PlayerLimits } from "@/lib/types";

export type PageSettings = { rules: GameRules; limits: PlayerLimits; submissionUrl: string | null };

// The settings every public page shows, served to the browser by /api/settings. When the
// database cannot be read the pages still render, with the environment's values and the
// defaults, and the fallback holds until the tab reloads. Auto-continue is forced off, because
// a stored value of zero could not be read. Only that route calls this: a route or the worker
// acting on fallback values would hide the outage.
async function orFallback<T>(event: string, read: () => Promise<T>, fallback: () => T) {
  try {
    return { value: await read(), fellBack: false };
  } catch (error) {
    console.error(
      JSON.stringify({ event, error: error instanceof Error ? error.message : String(error) }),
    );
    return { value: fallback(), fellBack: true };
  }
}

export async function pageSettings(): Promise<{ settings: PageSettings; fellBack: boolean }> {
  const [rules, limits] = await Promise.all([
    orFallback("game_rules_read_failed", currentGameRules, () => DEFAULT_GAME_RULES),
    orFallback(
      "limits_read_failed",
      async () => playerLimits(await currentLimits()),
      () => ({ ...playerLimits(fallbackLimits(process.env)), autoContinueTurns: 0 }),
    ),
  ]);
  return {
    settings: { rules: rules.value, limits: limits.value, submissionUrl: flagEndpointUrl() },
    fellBack: rules.fellBack || limits.fellBack,
  };
}
