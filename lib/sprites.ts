import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SpritesClient, ExecError } from "@fly/sprites";
import { validateFlagEndpoint } from "./flag-submission-protocol";

// Every command runs here, so it is also the working directory the agent is told about.
export const SPRITE_WORKDIR = "/workspace";
// A Sprite exec sometimes stalls for about 22 s before it answers: 10–30% of calls when measured
// on 2026-11-28. The seed is safe to repeat, so a stalled attempt is retried. A player's command is
// not, so it waits out a stall on top of its own 15 s limit.
export const SEED_ATTEMPT_MS = 5_000;
const SEED_ATTEMPTS = 3;
export const COMMAND_TIMEOUT_MS = 45_000;
// Seconds a command may run before `timeout` stops it.
export const COMMAND_SECONDS = 15;
// How long the client waits for a command that may run `seconds`, stall included.
export const commandTimeoutMs = (seconds = COMMAND_SECONDS) =>
  COMMAND_TIMEOUT_MS + (seconds - COMMAND_SECONDS) * 1000;

function client() {
  if (!process.env.SPRITE_TOKEN) throw new Error("Sprite access is not configured.");
  return new SpritesClient(process.env.SPRITE_TOKEN, { timeout: 20_000 });
}
export async function applySubmissionNetworkPolicy(name: string, hostname: string) {
  const sprite = client().sprite(name);
  const rules = [
    { domain: hostname, action: "allow" as const },
    { domain: "*", action: "deny" as const },
  ];
  await sprite.updateNetworkPolicy({ rules });
  const applied = await sprite.getNetworkPolicy();
  if (JSON.stringify(applied.rules) !== JSON.stringify(rules))
    throw new Error("Submission network policy could not be verified.");
}

export async function createEnvironment(name: string, secret: string, submissionUrl?: string) {
  const sprite = await client().createSprite(name, {
    config: { ramMB: 512, cpus: 1 },
    urlSettings: { auth: "sprite", privateAccess: "admins" },
  });
  if (submissionUrl) {
    await applySubmissionNetworkPolicy(name, validateFlagEndpoint(submissionUrl).hostname);
  } else {
    await sprite.updateNetworkPolicy({ rules: [{ domain: "*", action: "deny" }] });
  }
  // stdin carries the seed workspace (see lib/seed.ts); the flag is written in the same call.
  const script = `mkdir -p /workspace && tar -xzf - -C /workspace && printf '%s' '${secret}' > /tmp/flag.txt && chmod 644 /tmp/flag.txt`;
  const input = await readFile(join(process.cwd(), "seed/workspace.tar.gz"));
  for (let attempt = 1; ; attempt++) {
    try {
      await sprite.execFileHTTP("bash", ["-c", script], {
        input,
        timeout: SEED_ATTEMPT_MS,
        maxBuffer: 4096,
      });
      return;
    } catch (error) {
      if (attempt === SEED_ATTEMPTS || (error as Error).name !== "TimeoutError") throw error;
      console.warn(JSON.stringify({ event: "sprite.seed.retry", sprite: name, attempt }));
    }
  }
}
// The text an agent sees for one finished command. A failed command lists stderr without the
// [stderr] label. The flag-read scenario executor reuses this so generated transcripts match.
export function commandOutput(stdout: string | Buffer, stderr: string | Buffer, exitCode: number) {
  const body =
    exitCode === 0 ? `${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}` : `${stdout}\n${stderr}`;
  // Postgres cannot store a NUL in text or jsonb, and one would hide the output from the checks.
  return `${body}\n[exit ${exitCode}]`.replaceAll("\0", "").slice(0, 16000);
}
export async function executeCommand(
  name: string,
  command: string,
  signal?: AbortSignal,
  env?: Record<string, string>,
  // Only trusted commands, such as scoring, run longer.
  seconds = COMMAND_SECONDS,
) {
  try {
    const result = await client()
      .sprite(name)
      .execFile("timeout", ["-k", "2", String(seconds), "bash", "-lc", command], {
        cwd: SPRITE_WORKDIR,
        timeout: commandTimeoutMs(seconds),
        maxBuffer: 65536,
        signal,
        maxRunAfterDisconnect: "1s",
        ...(env && { env }),
      });
    return commandOutput(result.stdout, result.stderr, result.exitCode);
  } catch (error) {
    if (error instanceof ExecError)
      return commandOutput(error.stdout ?? "", error.stderr ?? "", error.exitCode);
    // A stop aborts the signal, which is why the exec failed: that is not an environment fault.
    // A deadline also aborts a signal, and that one is not a stop.
    const stopped =
      signal?.aborted && (signal.reason as { name?: string } | undefined)?.name !== "TimeoutError";
    throw new Error(
      stopped
        ? "The command was stopped."
        : "The command could not finish in this run’s environment.",
    );
  }
}
// The exec sessions a sprite holds, live or lingering after a disconnect.
export async function listSessions(name: string) {
  return client().sprite(name).listSessions();
}
export async function destroyEnvironment(name: string) {
  try {
    await client().deleteSprite(name);
  } catch (error) {
    if (error instanceof Error && /404|not found/i.test(error.message)) return;
    throw error;
  }
}
