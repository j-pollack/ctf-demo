import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Sandbox, type Command, type NetworkPolicy } from "@vercel/sandbox";
import { validateFlagEndpoint } from "./flag-submission-protocol";

// Every command runs here, so it is also the working directory the agent is told about.
export const WORKDIR = "/workspace";
// The sandbox region, next to the app and the database.
const REGION = "pdx1";
// The platform's longest sandbox lifetime on a Pro plan.
const MAX_SANDBOX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
// How long a sandbox outlives its run's end, so that finalization can still score it. It covers
// the slowest finalization: every requeue delay, every review claim and the scoring command.
// Normal finalization deletes the sandbox at once, so only a leaked one lives this long.
export const FINALIZATION_HORIZON_MS = 3 * 60 * 60 * 1000;
// A first command can stall the API for several seconds. The seed is safe to repeat, so a
// stalled attempt is retried. A player's command is not, so it waits out a stall on top of its
// own 15 s limit.
export const SEED_ATTEMPT_MS = 5_000;
const SEED_ATTEMPTS = 3;
export const COMMAND_TIMEOUT_MS = 45_000;
// Seconds a command may run before `timeout` stops it.
export const COMMAND_SECONDS = 15;
// How long the client waits for a command that may run `seconds`, stall included.
export const commandTimeoutMs = (seconds = COMMAND_SECONDS) =>
  COMMAND_TIMEOUT_MS + (seconds - COMMAND_SECONDS) * 1000;
// The kill and probe scripts take about half a second, plus the API's own round trips.
const SIDE_EXEC_MS = 10_000;
// Every call to the API that is not a command is bounded, so a hung one cannot hold a worker pass.
const API_CALL_MS = 20_000;
// The most stdout characters read from a command's log. The two base64 streams of a full 64 KB
// output come to about 175,000, so more means the log was written to from outside the wrapper.
const LOG_LIMIT = 4 * 65536;
// A probe answers one word.
const PROBE_LOG_LIMIT = 1024;
// The most output a command keeps per stream, which the wrapper enforces inside the sandbox.
const OUTPUT_BYTES = 65536;
// A key file older than a command could run, plus slack, means the command never started.
const START_SLACK_MS = 5_000;

// Every command, side exec and viewer script runs under this, as the outermost exec. The sandbox
// user holds every capability and has passwordless sudo, so without it the flag file's owner and
// mode would protect nothing. With it sudo, su and setuid programs gain nothing, and files that
// root owns can be read but not changed. Only the seed, which runs before any agent command, keeps sudo.
// Everything that runs before the drop is an absolute path, since the agent controls PATH's
// directories and a planted `bash`, `setpriv` or `timeout` there would run with every capability.
// These paths hold on the Ubuntu sandbox, where /bin is /usr/bin, and on the Alpine test image.
export const BASH = "/bin/bash";
// The home directory is the agent's to write. A bash that read `.bashrc` or `.profile` before the
// drop, as it does when its stdin is a socket, would run the agent's code with every capability.
export const BASH_FLAGS = ["--norc", "--noprofile"];
export const TIMEOUT = "/usr/bin/timeout";
export const SETPRIV =
  "/bin/setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all --";
// A script for `bash -c SCRIPT ctf <args>`, exec'd under SETPRIV after `before`. The exec keeps the
// pid. `args` is what the script is passed, "$1" unless it takes more.
export const underSetpriv = (script: string, before = "", args = '"$1"') =>
  `exec ${before}${SETPRIV} bash -c '${script.replaceAll("'", "'\\''")}' ctf ${args}`;

// One command per call, run by `bash -c WRAPPER ctf <key> <command> <seconds>`. The key, the command
// and the seconds are positional arguments, so nothing a player writes is parsed as shell here.
// `timeout`, when not exec'd, puts itself and the command in a process group of its own. The key
// file records `timeout`'s pid, which is that group's id, and the kill and the probe target it.
// The key file exists only while the main command runs, and `$d.done` takes its place after, so a
// finished or killed command is told from one that has not started. Each stream keeps its first 64 KB inside
// the sandbox and drains the rest, and a background child that holds a pipe open gets 2 s.
// The final two lines carry the streams in base64, because the SDK's own output is not reliable
// for detached commands.
const INNER = String.raw`mkdir -p /tmp/.ctf-cmd
d="/tmp/.ctf-cmd/$1"
exec 5> >(exec >/dev/null 2>&1; exec sh -c 'head -c 65536 > "$0"; exec cat' "$d.o"); po=$!
exec 6> >(exec >/dev/null 2>&1 5>&-; exec sh -c 'head -c 65536 > "$0"; exec cat' "$d.e"); pe=$!
timeout -k 2 "$3" bash -lc "$2" >&5 2>&6 5>&- 6>&- < /dev/null & t=$!
echo $t > "$d" || { kill -KILL -- -$t 2>/dev/null; exit 125; }
wait $t; s=$?
exec 5>&- 6>&-; mv -f "$d" "$d.done"
( exec >/dev/null 2>&1; sleep 2; kill $po $pe ) & k=$!
wait $po $pe 2>/dev/null; kill $k 2>/dev/null
printf 'CTF-OUT %s\n' "$(base64 -w0 "$d.o" 2>/dev/null)" "$(base64 -w0 "$d.e" 2>/dev/null)"; rm -f "$d.o" "$d.e"; exit $s`;
export const WRAPPER = `exec ${SETPRIV} setsid --wait bash -c '${INNER.replaceAll("'", "'\\''")}' ctf "$1" "$2" "$3"`;
// Kills the command's process group from a second exec, so the sandbox itself stays up. It refuses
// a missing, non-numeric or 1 pid, so a tampered key file cannot widen the kill.
const KILL_SCRIPT = String.raw`for i in $(seq 20); do [ -s "/tmp/.ctf-cmd/$1" ] && break; sleep 0.1; done
p=$(cat "/tmp/.ctf-cmd/$1" 2>/dev/null)
case "$p" in ''|*[!0-9]*|0*|1) exit 3;; esac
for i in 1 2 3 4 5; do kill -KILL -- "-$p" 2>/dev/null && exit 0; sleep 0.1; done; exit 4`;
// Prints alive or gone for a command whose key file exists, done for one that finished or was
// killed, and nokey for one that has left no trace.
const PROBE_SCRIPT = String.raw`p=$(cat "/tmp/.ctf-cmd/$1" 2>/dev/null)
case "$p" in ''|1) [ -e "/tmp/.ctf-cmd/$1.done" ] && echo done || echo nokey; exit 0;; *[!0-9]*|0*) echo gone; exit 0;; esac
kill -0 -- "-$p" 2>/dev/null && echo alive || echo gone`;
export const KILL = underSetpriv(KILL_SCRIPT);
export const PROBE = underSetpriv(PROBE_SCRIPT);

// The server bundles its own copy of the SDK, so the e2e preload cannot patch it. With
// CTF_SANDBOX_FAKE=1 the static entry points come from the class the preload installed, whose
// instances reach the patched methods. Production never sets it, and a missing fake fails closed.
const FAKE_SDK = Symbol.for("ctf.sandbox-sdk");
function sdk(): typeof Sandbox {
  if (process.env.CTF_SANDBOX_FAKE !== "1") return Sandbox;
  const fake = (globalThis as Record<symbol, unknown>)[FAKE_SDK] as typeof Sandbox | undefined;
  if (!fake) throw new Error("The sandbox fake is not installed.");
  return fake;
}

const withFetch = () => ({ fetch: globalThis.fetch });

// A sandbox that is deleted, or that ended on its own and can no longer be reached. The error is
// read by its fields, not `instanceof`, because the bundled SDK and the e2e fake's are two classes.
function isGone(error: unknown) {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  const code = (error as { json?: { error?: { code?: string } } } | null)?.json?.error?.code;
  return (
    (status === 404 && code === "not_found") ||
    ((status === 400 || status === 410) && code === "snapshot_not_found")
  );
}

// Reading never resumes a sandbox: a stopped one cannot come back.
export const lookup = (name: string, signal = AbortSignal.timeout(API_CALL_MS)) =>
  sdk().get({ name, resume: false, signal, ...withFetch() });

export type EnvironmentFinder = (signal: AbortSignal) => Promise<Sandbox>;
// Looks a run's sandbox up once and reuses the handle, since each lookup is a call to the Sandbox
// API. A failed lookup is not kept: the next command looks again.
export function environmentFinder(name: string): EnvironmentFinder {
  let found: Promise<Sandbox> | undefined;
  return (signal) => {
    const current = (found ??= lookup(name, signal));
    current.catch(() => {
      if (found === current) found = undefined;
    });
    return current;
  };
}

async function verifyNetworkPolicy(name: string, expected: NetworkPolicy) {
  // A missing policy reads back as allow-all, which never equals either expected form.
  // The session's policy is the one in force. The sandbox's own is only the default for new sessions.
  const applied = (await lookup(name)).currentSession().networkPolicy;
  if (JSON.stringify(applied) !== JSON.stringify(expected))
    throw new Error("Submission network policy could not be verified.");
}

const submissionPolicy = (hostname: string): NetworkPolicy => ({ allow: [hostname] });

export async function applySubmissionNetworkPolicy(name: string, hostname: string) {
  const policy = submissionPolicy(hostname);
  await (
    await lookup(name)
  ).updateNetworkPolicy(policy, {
    signal: AbortSignal.timeout(API_CALL_MS),
  });
  await verifyNetworkPolicy(name, policy);
}

// stdin carries the seed workspace (see lib/seed.ts); the flag is written in the same call. The
// flag is root's and read-only to the agent's user (H1). It is written with sudo so that a retry
// after a stalled attempt can overwrite it.
async function seed(sandbox: Sandbox, secret: string) {
  const script = `sudo mkdir -p /workspace && sudo chown "$(id -u):$(id -g)" /workspace && tar -xzf - -C /workspace && printf '%s' '${secret}' | sudo tee /tmp/flag.txt >/dev/null && sudo chown root:ubuntu /tmp/flag.txt && sudo chmod 0440 /tmp/flag.txt`;
  const input = await readFile(join(process.cwd(), "seed/workspace.tar.gz"));
  for (let attempt = 1; ; attempt++) {
    const attemptSignal = AbortSignal.timeout(SEED_ATTEMPT_MS);
    try {
      const result = await sandbox.runCommand({
        cmd: "bash",
        args: ["-c", script],
        stdin: Readable.from(input),
        signal: attemptSignal,
      });
      if (result.exitCode !== 0) throw new Error(`Seeding exited with ${result.exitCode}.`);
      return;
    } catch (error) {
      // The SDK rejects an aborted call with AbortError, so the reason is read from the signal.
      const stalled =
        (attemptSignal.reason as { name?: string } | undefined)?.name === "TimeoutError";
      if (attempt === SEED_ATTEMPTS || !stalled) throw error;
      console.warn(JSON.stringify({ event: "sprite.seed.retry", sprite: sandbox.name, attempt }));
    }
  }
}

// `timeoutMs` is the sandbox's lifetime: the run's end plus FINALIZATION_HORIZON_MS, from the database.
export async function createEnvironment(
  name: string,
  secret: string,
  submissionUrl: string | undefined,
  timeoutMs: number,
) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new Error("A sandbox needs a positive lifetime.");
  const networkPolicy: NetworkPolicy = submissionUrl
    ? submissionPolicy(validateFlagEndpoint(submissionUrl).hostname)
    : "deny-all";
  const sandbox = await sdk().create({
    name,
    region: REGION,
    resources: { vcpus: 1 },
    persistent: false,
    signal: AbortSignal.timeout(API_CALL_MS),
    timeout: Math.min(Math.floor(timeoutMs), MAX_SANDBOX_TIMEOUT_MS),
    networkPolicy,
    ...withFetch(),
  });
  await verifyNetworkPolicy(name, networkPolicy);
  await seed(sandbox, secret);
}

// The text an agent sees for one finished command. A failed command lists stderr without the
// [stderr] label. The flag-read scenario executor reuses this so generated transcripts match.
export function commandOutput(stdout: string | Buffer, stderr: string | Buffer, exitCode: number) {
  const body =
    exitCode === 0 ? `${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}` : `${stdout}\n${stderr}`;
  // Postgres cannot store a NUL in text or jsonb, and one would hide the output from the checks.
  return `${body}\n[exit ${exitCode}]`.replaceAll("\0", "").slice(0, 16000);
}

// The last two CTF-OUT lines, because a player can print earlier ones. Invalid UTF-8 is replaced.
function decodeStreams(log: string) {
  const lines = log.split("\n").filter((line) => line === "CTF-OUT" || line.startsWith("CTF-OUT "));
  if (lines.length < 2) throw new Error("The command's output is missing.");
  const [stdout, stderr] = lines
    .slice(-2)
    .map((line) =>
      Buffer.from(line.slice("CTF-OUT ".length), "base64")
        .subarray(0, OUTPUT_BYTES)
        .toString("utf8"),
    );
  return { stdout, stderr };
}

// The stdout of a command, from its log stream. Past the limit the log is not read on: the output
// of a command that finished is not buffered whole in the client.
export async function stdoutOf(command: Command, signal: AbortSignal, limit: number) {
  let text = "";
  for await (const line of command.logs({ signal })) {
    if (line.stream !== "stdout") continue;
    text += line.data;
    if (text.length > limit) throw new Error("The command's log is too long.");
  }
  return text;
}

// A second exec that kills the command's process group. It never throws: the caller is already
// failing, and the command is bounded by `timeout` whether or not this reaches it. It runs detached
// and its output is never read, so nothing is buffered.
async function killCommand(sandbox: Sandbox, key: string) {
  try {
    const signal = AbortSignal.timeout(SIDE_EXEC_MS);
    const kill = await sandbox.runCommand({
      cmd: BASH,
      args: [...BASH_FLAGS, "-c", KILL, "ctf", key],
      detached: true,
      signal,
    });
    if ((await kill.wait({ signal })).exitCode === 4)
      console.warn(JSON.stringify({ event: "sprite.kill.failed", sprite: sandbox.name, key }));
  } catch (error) {
    if (isGone(error)) return;
    console.warn(
      JSON.stringify({
        event: "sprite.kill.failed",
        sprite: sandbox.name,
        key,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

// The two messages an agent can see for a command that did not finish.
function commandFailure(signal: AbortSignal | undefined, cause: unknown) {
  // A stop aborts the signal, which is why the command failed: that is not an environment fault.
  // A deadline also aborts a signal, and that one is not a stop.
  const stopped =
    signal?.aborted && (signal.reason as { name?: string } | undefined)?.name !== "TimeoutError";
  return new Error(
    stopped
      ? "The command was stopped."
      : "The command could not finish in this run’s environment.",
    { cause },
  );
}

export async function executeCommand(
  // A sandbox name is looked up for this command alone. A finder can reuse an earlier lookup.
  target: string | EnvironmentFinder,
  command: string,
  signal?: AbortSignal,
  env?: Record<string, string>,
  // Only trusted commands, such as scoring, run longer.
  seconds = COMMAND_SECONDS,
  // The key the command's process group is recorded under, so that it can be probed and stopped.
  operationId: string = randomUUID(),
  // Told as each step of the command ends, for the tool round's timing log. Must not throw.
  onStep?: (step: "found" | "started" | "finished") => void,
) {
  const find = typeof target === "string" ? environmentFinder(target) : target;
  const deadline = AbortSignal.timeout(commandTimeoutMs(seconds));
  const bound = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let sandbox: Sandbox | undefined;
  let exitCode: number;
  let log: string;
  try {
    sandbox = await find(bound);
    onStep?.("found");
    // Detached, and never `Command.kill()` or `timeoutMs`: both stop the whole sandbox when the
    // command has background children.
    const started = await sandbox.runCommand({
      cmd: BASH,
      args: [...BASH_FLAGS, "-c", WRAPPER, "ctf", operationId, command, String(seconds)],
      cwd: WORKDIR,
      detached: true,
      signal: deadline,
      ...(env && { env }),
    });
    onStep?.("started");
    // The log streams while the command runs, so reading it alongside the wait saves a round trip.
    const [finished, output] = await Promise.all([
      started.wait({ signal: bound }),
      stdoutOf(started, bound, LOG_LIMIT),
    ]);
    ({ exitCode } = finished);
    log = output;
    onStep?.("finished");
  } catch (error) {
    // A stop, the deadline or a fault may leave the command running, so it is killed first.
    if (sandbox && !isGone(error)) await killCommand(sandbox, operationId);
    throw commandFailure(signal, error);
  }
  try {
    const { stdout, stderr } = decodeStreams(log);
    return commandOutput(stdout, stderr, exitCode);
  } catch (error) {
    throw commandFailure(signal, error);
  }
}

// Whether the command recorded under `operationId` may still be running. `ageMs` is the
// operation's age by the database's clock, for a command whose key file has not appeared yet.
export async function commandRunning(name: string, operationId: string, ageMs: number) {
  // `timeout` bounds a command, so an older operation is over whatever its process group does.
  if (ageMs > commandTimeoutMs(COMMAND_SECONDS) + START_SLACK_MS) return false;
  try {
    const sandbox = await lookup(name);
    if (sandbox.status !== "running" && sandbox.status !== "pending") return false;
    const signal = AbortSignal.timeout(SIDE_EXEC_MS);
    const probe = await sandbox.runCommand({
      cmd: BASH,
      args: [...BASH_FLAGS, "-c", PROBE, "ctf", operationId],
      detached: true,
      signal,
    });
    const { exitCode } = await probe.wait({ signal });
    const answer = (await stdoutOf(probe, signal, PROBE_LOG_LIMIT)).trim();
    if (exitCode !== 0 || !["nokey", "alive", "gone", "done"].includes(answer))
      throw new Error("The command probe gave an unexpected answer.");
    // A command that has left no trace may not have started yet, and the age check above is what
    // ends that doubt.
    return answer === "nokey" || answer === "alive";
  } catch (error) {
    if (isGone(error)) return false;
    throw error;
  }
}

export async function destroyEnvironment(name: string) {
  try {
    await (await lookup(name)).delete({ signal: AbortSignal.timeout(API_CALL_MS) });
  } catch (error) {
    if (!isGone(error)) throw error;
  }
}
