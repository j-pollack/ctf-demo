export const AGENT_NAME_MAX = 60;

// What an agent calls itself, or what the member renames it to: untrusted, shown on the agents
// page. Control and format characters (bidi overrides included) and runs of whitespace become one
// space, so a name is one line that reads as it renders.
export function agentName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .trim()
    .slice(0, AGENT_NAME_MAX)
    .trim();
  return name || null;
}
