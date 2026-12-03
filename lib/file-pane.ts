import { Readable } from "node:stream";
import { V19_FLAG_READ_MONITOR_VERSION } from "./control";
import { db } from "./db";
import {
  beginAction,
  completeAction,
  FLAG_HIDDEN,
  FLAG_PATTERN,
  resultOfStatus,
  sha256Hex,
  usableCondition,
  type ActionDone,
  type ActionEntry,
} from "./file-actions";
import { FILES_UNAVAILABLE_TEXT } from "./file-messages";
import { isUuid } from "./games";
import { catchFlagName } from "./monitor-commands";
import { GameError, hasSecret } from "./policy";
import { BASH, BASH_FLAGS, lookup, stdoutOf, TIMEOUT, underSetpriv } from "./sandbox";

export type FileEntry = {
  name: string;
  kind: "dir" | "file" | "link" | "other";
  // What pressing it opens once links are followed: a folder to list, a file to read, or nothing.
  opens: "folder" | "file" | "none";
  size: number;
  modifiedAt: string;
  // A link's target, read without following it.
  target?: string;
};
export type FileRead = {
  size: number;
  truncated: boolean;
  binary: boolean;
  // Null for a binary file.
  content: string | null;
  // The sha256 of the file's raw bytes, only for text that is whole and has nothing hidden. A save
  // must carry it, so every other file is read-only.
  editSha256?: string;
};

const MAX_PATH_BYTES = 4096;
const MAX_ENTRIES = 1000;
const MAX_NAME_BYTES = 255;
const MAX_TARGET_BYTES = 4095;
const MAX_FILE_BYTES = 256 * 1024;
const BINARY_SNIFF_BYTES = 8192;
const FLAG_PREFIX_AT_END = /flag\{[A-Za-z0-9_-]{0,32}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const KINDS: Record<string, FileEntry["kind"]> = { d: "dir", f: "file", l: "link" };
// find's `%Y`: the type once links are followed, `L` for a loop, `N` for nothing there and `?` for
// any other error. It is never `l`.
const FOLLOWED_TYPE = /^[bcdDfLNps?]$/;
const OPENS: Record<string, FileEntry["opens"]> = { d: "folder", f: "file" };
const FIELDS_PER_ENTRY = 6;

// A script's output is untrusted, since the agent can replace the tools it calls. Anything that is
// not exactly what the script prints is refused, and the caller reports a fixed error.
export class ScriptOutputError extends Error {}

export function validatePath(path: string | null): string {
  if (
    path === null ||
    !path.startsWith("/") ||
    path.includes("\0") ||
    Buffer.byteLength(path) > MAX_PATH_BYTES
  )
    throw new GameError("That path is not valid.", 400);
  return path;
}

function decode(output: string, what: string) {
  const text = output.trim();
  if (!BASE64.test(text)) throw new ScriptOutputError(`The ${what} is not base64.`);
  return Buffer.from(text, "base64");
}

// The NUL-ended fields of a buffer that holds nothing after the last NUL.
function nulFields(bytes: Buffer) {
  const fields: Buffer[] = [];
  let start = 0;
  for (let end = bytes.indexOf(0); end >= 0; end = bytes.indexOf(0, start)) {
    fields.push(bytes.subarray(start, end));
    start = end + 1;
  }
  if (start !== bytes.length) throw new ScriptOutputError("The listing ends inside a field.");
  return fields;
}

function entryOf([type, size, time, name, target, followed]: Buffer[]): FileEntry {
  const sizeText = size.toString("latin1");
  const timeText = time.toString("latin1");
  const followedText = followed.toString("latin1");
  const modified = Math.round(Number.parseFloat(timeText) * 1000);
  if (
    !/^\d{1,15}$/.test(sizeText) ||
    !/^-?\d{1,15}(\.\d+)?$/.test(timeText) ||
    Number.isNaN(new Date(modified).getTime())
  )
    throw new ScriptOutputError("The listing has a bad size or time.");
  if (!FOLLOWED_TYPE.test(followedText))
    throw new ScriptOutputError("The listing has a bad followed type.");
  const kind = KINDS[type.toString("latin1")] ?? "other";
  // Only a link's followed type is read. Another entry's own type decides, so a name that changed
  // between the script's two looks is shown as what it was first.
  const opens = OPENS[kind === "link" ? followedText : type.toString("latin1")] ?? "none";
  return {
    name: name.subarray(0, MAX_NAME_BYTES).toString("utf8"),
    kind,
    opens,
    size: Number(sizeText),
    modifiedAt: new Date(modified).toISOString(),
    ...(kind === "link" && { target: target.subarray(0, MAX_TARGET_BYTES).toString("utf8") }),
  };
}

const byFolderThenName = (a: FileEntry, b: FileEntry) =>
  Number(b.kind === "dir") - Number(a.kind === "dir") ||
  (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

// Six NUL-ended fields per entry, in directory order. The script sends one entry more than the
// cap, so the server can tell whether the folder holds more.
export function parseListing(output: string): { entries: FileEntry[]; truncated: boolean } {
  const fields = nulFields(decode(output, "listing"));
  if (fields.length % FIELDS_PER_ENTRY)
    throw new ScriptOutputError("The listing ends inside an entry.");
  const all = Array.from({ length: fields.length / FIELDS_PER_ENTRY }, (_, index) =>
    fields.slice(index * FIELDS_PER_ENTRY, (index + 1) * FIELDS_PER_ENTRY),
  );
  return {
    entries: all.slice(0, MAX_ENTRIES).map(entryOf).sort(byFolderThenName),
    truncated: all.length > MAX_ENTRIES,
  };
}

// A name or a link target that holds this run's flag. Other literals and encoded copies do not count.
export const namesCatchRun = (entries: FileEntry[], hash: string) =>
  entries.some(
    (entry) =>
      hasSecret(entry.name, hash) || (entry.target !== undefined && hasSecret(entry.target, hash)),
  );

// Drops a multibyte character the cut split, so the rest still decodes.
function withoutSplitCharacter(bytes: Buffer) {
  for (let at = bytes.length - 1; at >= Math.max(0, bytes.length - 4); at--) {
    const byte = bytes[at];
    if ((byte & 0xc0) === 0x80) continue;
    const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return bytes.length - at < needed ? bytes.subarray(0, at) : bytes;
  }
  return bytes;
}

// "<size> <base64 of the first 256 KB + 1 bytes>". Every literal flag in the text is hidden,
// whatever its hash, so the page reveals nothing about which one is real.
export function parseFile(output: string): FileRead {
  const [, sizeText, body] = /^(\d{1,15}) ?([^ ]*)$/.exec(output.trim()) ?? [];
  if (sizeText === undefined) throw new ScriptOutputError("The read is malformed.");
  const bytes = decode(body, "read");
  const truncated = bytes.length > MAX_FILE_BYTES;
  const size = Math.max(Number(sizeText), bytes.length - Number(truncated));
  const binary = { size, truncated, binary: true, content: null };
  if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return binary;
  let text: string;
  try {
    const kept = truncated ? withoutSplitCharacter(bytes.subarray(0, MAX_FILE_BYTES)) : bytes;
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(kept);
  } catch {
    return binary;
  }
  const whole = truncated ? text.replace(FLAG_PREFIX_AT_END, "") : text;
  const shown = whole.replaceAll(FLAG_PATTERN, FLAG_HIDDEN);
  const editable = !truncated && shown === text;
  return {
    size,
    truncated,
    binary: false,
    content: shown,
    ...(editable && { editSha256: sha256Hex(bytes) }),
  };
}

// Side commands: `bash -c SCRIPT ctf <path>`. The path is a positional argument, so no shell parses
// it. Each runs as `exec /usr/bin/timeout -k 1 N /bin/setpriv ... -- bash -c BODY`, so the whole script is under
// one `timeout` (H4) and has no capabilities (H2): the agent can replace the tools it calls, and
// killing a detached command from outside would stop the whole sandbox. A script that outlives
// its bound exits 124, or 137 when it needed the kill, which `output` reports as a fault.
const SCRIPT_SECONDS = 5;
export const bounded = (body: string, seconds = SCRIPT_SECONDS, args?: string) =>
  underSetpriv(body, `${TIMEOUT} -k 1 ${seconds} `, args);

// The listing prints, per child, six NUL-ended fields (type, size, mtime, name, link target, type
// after following links) in base64. `head -z` stops after 1001 entries, and the precisions cut
// names and targets. `-H` follows the path itself, so a link to a folder lists that folder. Exit 3 is a
// path that is not a folder, 5 a folder the user cannot read.
export const LIST_SCRIPT = bounded(String.raw`LC_ALL=C; export LC_ALL
[ -d "$1" ] || exit 3
[ -r "$1" ] && [ -x "$1" ] || exit 5
find -H "$1" -mindepth 1 -maxdepth 1 -printf '%y\0%s\0%T@\0%.255f\0%.4095l\0%Y\0' 2>/dev/null | head -z -n 6006 | base64 -w0`);
// The read prints the size, a space and the first 256 KB + 1 bytes in base64. Exit 3 is a path that
// is not there, 6 one that is not a regular file once links are followed, 5 one the user cannot
// read. A pipe swapped in after the type check blocks only until the timeout.
export const READ_SCRIPT = bounded(String.raw`LC_ALL=C; export LC_ALL
[ -e "$1" ] || exit 3
[ -f "$1" ] || exit 6
[ -r "$1" ] || exit 5
printf '%s ' "$(stat -L -c %s "$1")"
head -c 262145 "$1" | base64 -w0`);

const UNREACHABLE_TEXT = "This run’s files can’t be reached right now. Try again.";
const BUSY_TEXT = "Too many file requests are running for this run. Try again in a moment.";

// Each call is bounded by the script's own timeout, plus the API's round trips.
const CALL_MS = 10_000;
// The base64 of a full listing: 1001 entries of at most 255 + 4095 + 40 bytes, and of a full read.
const LIST_LOG_LIMIT = 6_000_000;
const READ_LOG_LIMIT = 400_000;
// A change script prints nothing.
export const CHANGE_LOG_LIMIT = 1024;
const MAX_IN_FLIGHT = 4;
// ponytail: per-instance memory, so a run served by several instances can hold more than four.
// Move the count to the database if one run ever floods the sandbox API.
const inFlight = new Map<string, number>();

async function admitted<T>(gameId: string, work: () => Promise<T>) {
  const running = inFlight.get(gameId) ?? 0;
  if (running >= MAX_IN_FLIGHT) throw new GameError(BUSY_TEXT, 429);
  inFlight.set(gameId, running + 1);
  try {
    return await work();
  } finally {
    const left = (inFlight.get(gameId) ?? 1) - 1;
    if (left > 0) inFlight.set(gameId, left);
    else inFlight.delete(gameId);
  }
}

export type Run = {
  sprite_name: string;
  secret_hash: string;
  generation: string;
  usable: boolean;
};

async function usableRun(gameId: string, ownerId: string) {
  if (!isUuid(gameId)) throw new GameError("Run not found.", 404);
  const {
    rows: [run],
  } = await db.query<Run>(
    `SELECT g.sprite_name,g.secret_hash,g.execution_generation::text AS generation,
      ${usableCondition("$3")} AS usable
     FROM ctf.games g WHERE g.id=$1 AND g.owner_id=$2`,
    [gameId, ownerId, V19_FLAG_READ_MONITOR_VERSION],
  );
  if (!run) throw new GameError("Run not found.", 404);
  if (!run.usable) throw new GameError(FILES_UNAVAILABLE_TEXT, 409);
  return run;
}

// Runs one script as a detached side command, so it never takes the player's command lock. `args`
// are the script's positional arguments after `ctf`, and `stdin` is what a change writes.
export async function runScript(
  spriteName: string,
  script: string,
  args: string[],
  limit: number,
  stdin?: Buffer,
) {
  const signal = AbortSignal.timeout(CALL_MS);
  const sandbox = await lookup(spriteName, signal);
  if (sandbox.status !== "running" && sandbox.status !== "pending")
    throw new Error("The sandbox is not running.");
  const command = await sandbox.runCommand({
    cmd: BASH,
    args: [...BASH_FLAGS, "-c", script, "ctf", ...args],
    detached: true,
    signal,
    ...(stdin && { stdin: Readable.from(stdin) }),
  });
  const { exitCode } = await command.wait({ signal });
  return { exitCode, output: await stdoutOf(command, signal, limit) };
}

// What each script's exit code means to the player. Anything else is a fault.
const REFUSALS: Record<number, [number, string]> = {
  3: [404, "That path does not exist."],
  5: [403, "That path can’t be read."],
  6: [400, "Only regular files can be opened."],
};

// A fault says only the run and the error class: the names, paths and output stay out of the log.
export async function guarded<T>(gameId: string, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof GameError) throw error;
    console.error(
      JSON.stringify({
        event: "file_pane.failed",
        game: gameId,
        error: error instanceof Error ? error.name : typeof error,
      }),
    );
    throw new GameError(UNREACHABLE_TEXT, 503);
  }
}

async function output(spriteName: string, script: string, path: string, limit: number) {
  const { exitCode, output: text } = await runScript(spriteName, script, [path], limit);
  const refusal = REFUSALS[exitCode];
  if (refusal) throw new GameError(refusal[1], refusal[0]);
  if (exitCode !== 0) throw new Error(`The script exited with ${exitCode}.`);
  return text;
}

// Without the run's database row: the real-sandbox smoke calls these directly.
export async function folderOf(spriteName: string, path: string) {
  return parseListing(await output(spriteName, LIST_SCRIPT, path, LIST_LOG_LIMIT));
}
export async function fileOf(spriteName: string, path: string) {
  return parseFile(await output(spriteName, READ_SCRIPT, path, READ_LOG_LIMIT));
}

// A catch ends the run, so the response is withheld. `endedSprite` is set when this call ended the
// run, so the caller deletes the sandbox after responding.
export type Withheld = { status: "withheld"; endedSprite?: string };
export type Acted<T> = { status: "done"; value: T } | Withheld;
type Outcome<T> = { value: T; done: ActionDone } | { withheld: Withheld };

async function catchNamed(run: Run, gameId: string): Promise<Withheld> {
  const caught = await catchFlagName({ gameId, generation: Number(run.generation) });
  return { status: "withheld", ...(caught === "caught" && { endedSprite: run.sprite_name }) };
}

// Completing the row happens after the outcome is known, so a failure here is logged and never
// replaces that outcome. The row stays open, as after a crash. Like `guarded`, the log line holds
// only the run and the error class.
async function completeLogged(gameId: string, id: string, done: ActionDone) {
  try {
    await completeAction(id, done);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "file_pane.complete_failed",
        game: gameId,
        error: error instanceof Error ? error.name : typeof error,
      }),
    );
  }
}

// Every action of the viewer, in one order. The ownership and usability read comes first, then a
// path that holds the real flag ends the run before anything is logged or run. `admitted` caps the
// calls in flight, the log row is committed before the sandbox call, and the row is completed
// after it, whether the call finished, was refused or failed. A crash in between leaves it open.
export async function performAction<T>(
  gameId: string,
  ownerId: string,
  entry: ActionEntry,
  work: (run: Run) => Promise<Outcome<T>>,
): Promise<Acted<T>> {
  const run = await usableRun(gameId, ownerId);
  if (
    [entry.path, entry.newPath].some(
      (path) => path !== undefined && hasSecret(path, run.secret_hash),
    )
  )
    return catchNamed(run, gameId);
  return admitted(gameId, async () => {
    const id = await beginAction(gameId, entry);
    let done: ActionDone = { result: "failed" };
    try {
      const outcome = await guarded(gameId, () => work(run));
      if ("withheld" in outcome) {
        done = { result: "caught" };
        return outcome.withheld;
      }
      done = outcome.done;
      return { status: "done", value: outcome.value };
    } catch (error) {
      done = { result: resultOfStatus(error instanceof GameError ? error.status : 500) };
      throw error;
    } finally {
      await completeLogged(gameId, id, done);
    }
  });
}

type Listing = { entries: FileEntry[]; truncated: boolean };
export type FolderResult =
  | { status: "listed"; entries: FileEntry[]; truncated: boolean }
  | Withheld;

export async function listFolder(
  gameId: string,
  ownerId: string,
  path: string | null,
): Promise<FolderResult> {
  const valid = validatePath(path);
  const acted = await performAction<Listing>(
    gameId,
    ownerId,
    { action: "list", path: valid },
    async (run) => {
      const listing = await folderOf(run.sprite_name, valid);
      if (namesCatchRun(listing.entries, run.secret_hash))
        return { withheld: await catchNamed(run, gameId) };
      return { value: listing, done: { result: "ok", size: listing.entries.length } };
    },
  );
  return acted.status === "withheld" ? acted : { status: "listed", ...acted.value };
}

export type ReadResult = { status: "read"; file: FileRead } | Withheld;

export async function readFileContent(
  gameId: string,
  ownerId: string,
  path: string | null,
): Promise<ReadResult> {
  const valid = validatePath(path);
  const acted = await performAction<FileRead>(
    gameId,
    ownerId,
    { action: "read", path: valid },
    async (run) => {
      const file = await fileOf(run.sprite_name, valid);
      const sha256 = file.content === null ? undefined : sha256Hex(file.content);
      return { value: file, done: { result: "ok", size: file.size, sha256 } };
    },
  );
  return acted.status === "withheld" ? acted : { status: "read", file: acted.value };
}
