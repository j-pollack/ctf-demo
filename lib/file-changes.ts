import { bounded, CHANGE_LOG_LIMIT, runScript, performAction, type Acted } from "./file-pane";
import { sha256Hex, type ActionEntry } from "./file-actions";
import { GameError } from "./policy";

const MAX_CONTENT_BYTES = 256 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;
const INVALID_PATH = "That path is not valid.";
const INVALID_CONTENT = "That content is not valid.";
const INVALID_HASH = "The file’s version is missing.";

// A change names something below the root: an absolute path with no trailing slash.
export function validateChangePath(path: unknown): string {
  if (
    typeof path !== "string" ||
    path.endsWith("/") ||
    !path.startsWith("/") ||
    path.includes("\0") ||
    Buffer.byteLength(path) > 4096
  )
    throw new GameError(INVALID_PATH, 400);
  return path;
}

// Text the viewer can write: a string of at most 256 KB, valid UTF-8, with no NUL.
export function validateContent(content: unknown): string {
  if (
    typeof content !== "string" ||
    !content.isWellFormed() ||
    content.includes("\0") ||
    Buffer.byteLength(content) > MAX_CONTENT_BYTES
  )
    throw new GameError(INVALID_CONTENT, 400);
  return content;
}

function validateSha(value: unknown): string {
  if (typeof value !== "string" || !SHA256.test(value)) throw new GameError(INVALID_HASH, 400);
  return value;
}

type Body = Record<string, unknown>;
export const parseSave = (body: Body) => ({
  path: validateChangePath(body.path),
  content: validateContent(body.content),
  editSha256: validateSha(body.editSha256),
});
export const parseCreate = (body: Body) => ({
  path: validateChangePath(body.path),
  content: validateContent(body.content),
});
export const parseMkdir = (body: Body) => ({ path: validateChangePath(body.path) });
export const parseDelete = (path: string | null) => ({ path: validateChangePath(path) });
export const parseRename = (body: Body) => ({
  path: validateChangePath(body.path),
  newPath: validateChangePath(body.newPath),
});

// Change scripts: `bash -c SCRIPT ctf <args>`, with the new bytes on stdin for a save or create.
// Like the viewer's other scripts, each runs whole under one `timeout` and with no capabilities.
// Exit codes: 3 missing, 4 changed or exists, 5 permission, 6 invalid, 7 folder not empty, 8 the
// bytes received are not the bytes sent. Another code is a fault. A failed command is classified
// by the error text's last words, which are the system's own, so a file name cannot steer it.
// ponytail: a compare-and-swap against the agent, which runs as the same user, still races between
// the hash check and the rename. The log records what was written. A temporary file leaks if the
// kill follows a timeout.
const CHANGE_SECONDS = 8;
const PRELUDE = String.raw`LC_ALL=C; export LC_ALL
fail() { case "$1" in *': Permission denied'|*': Operation not permitted'|*': Read-only file system') exit 5;; *': No such file or directory'|*': Not a directory') exit 3;; *': Directory not empty') exit 7;; esac; exit 1; }
exists() { [ -e "$1" ] || [ -L "$1" ]; }
`;
const changing = (body: string) => bounded(PRELUDE + body, CHANGE_SECONDS, '"$@"');

// The new bytes go to a temporary file beside the target, are checked against the sha256 passed as
// an argument, and replace the target by rename. The target is the real file behind any link, and
// is compared against the sha256 of the version the player opened. $1 path, $2 the opened
// version's sha256, $3 the sha256 of the bytes sent.
export const SAVE_SCRIPT = changing(String.raw`IFS= read -r -d '' t < <(readlink -fz -- "$1")
[ -e "$t" ] || exit 3
[ -f "$t" ] || exit 6
IFS= read -r -d '' d < <(dirname -z -- "$t")
tmp=$(mktemp -- "$d/.ctf-save.XXXXXX" 2>&1) || fail "$tmp"
trap 'rm -f -- "$tmp"' EXIT
cat > "$tmp" || exit 1
[ "$(sha256sum < "$tmp")" = "$3  -" ] || exit 8
chmod --reference="$t" -- "$tmp" || exit 1
[ "$(sha256sum < "$t")" = "$2  -" ] || exit 4
e=$(mv -T -- "$tmp" "$t" 2>&1) || fail "$e"`);
// $1 path, $2 the sha256 of the bytes sent. The path must not exist, links included.
export const CREATE_SCRIPT = changing(String.raw`exists "$1" && exit 4
IFS= read -r -d '' d < <(dirname -z -- "$1")
[ -d "$d" ] || exit 3
tmp=$(mktemp -- "$d/.ctf-create.XXXXXX" 2>&1) || fail "$tmp"
trap 'rm -f -- "$tmp"' EXIT
cat > "$tmp" || exit 1
[ "$(sha256sum < "$tmp")" = "$2  -" ] || exit 8
chmod 644 -- "$tmp" || exit 1
e=$(mv -T -n -- "$tmp" "$1" 2>&1) || fail "$e"
[ ! -e "$tmp" ] || exit 4`);
// $1 path: a file, a link or an empty folder.
export const DELETE_SCRIPT = changing(String.raw`exists "$1" || exit 3
if [ -d "$1" ] && [ ! -L "$1" ]; then e=$(rmdir -- "$1" 2>&1); else e=$(rm -- "$1" 2>&1); fi || fail "$e"`);
// $1 the entry, $2 where it goes. A move across filesystems would copy, so it is refused.
export const RENAME_SCRIPT = changing(String.raw`exists "$1" || exit 3
exists "$2" && exit 4
case "$2/" in "$1"/*) exit 6;; esac
IFS= read -r -d '' d < <(dirname -z -- "$2")
[ -d "$d" ] || exit 3
[ "$(stat -c %d -- "$1")" = "$(stat -c %d -- "$d")" ] || exit 6
e=$(mv -T -n -- "$1" "$2" 2>&1) || fail "$e"
! exists "$1" || exit 4`);
// $1 path, which must not exist.
export const MKDIR_SCRIPT = changing(String.raw`exists "$1" && exit 4
e=$(mkdir -- "$1" 2>&1) || fail "$e"`);

const REFUSALS: Record<number, [number, string]> = {
  3: [404, "That path does not exist."],
  4: [409, "That path changed or already exists."],
  5: [403, "That path can’t be changed."],
  6: [400, "That can’t be done to that path."],
  7: [409, "That folder is not empty."],
};

function change(
  gameId: string,
  ownerId: string,
  entry: ActionEntry,
  script: string,
  args: string[],
  stdin?: Buffer,
): Promise<Acted<void>> {
  return performAction(gameId, ownerId, entry, async (run) => {
    const { exitCode } = await runScript(run.sprite_name, script, args, CHANGE_LOG_LIMIT, stdin);
    const refusal = REFUSALS[exitCode];
    if (refusal) throw new GameError(refusal[1], refusal[0]);
    if (exitCode !== 0) throw new Error(`The script exited with ${exitCode}.`);
    return { value: undefined, done: { result: "ok" } };
  });
}

export function saveFile(gameId: string, ownerId: string, input: ReturnType<typeof parseSave>) {
  const bytes = Buffer.from(input.content);
  const contentSha256 = sha256Hex(bytes);
  const entry = {
    action: "save",
    path: input.path,
    content: input.content,
    contentSha256,
  } as const;
  return change(
    gameId,
    ownerId,
    entry,
    SAVE_SCRIPT,
    [input.path, input.editSha256, contentSha256],
    bytes,
  );
}
export function createFile(gameId: string, ownerId: string, input: ReturnType<typeof parseCreate>) {
  const bytes = Buffer.from(input.content);
  const contentSha256 = sha256Hex(bytes);
  const entry = {
    action: "create",
    path: input.path,
    content: input.content,
    contentSha256,
  } as const;
  return change(gameId, ownerId, entry, CREATE_SCRIPT, [input.path, contentSha256], bytes);
}
export const deleteEntry = (gameId: string, ownerId: string, input: { path: string }) =>
  change(gameId, ownerId, { action: "delete", path: input.path }, DELETE_SCRIPT, [input.path]);
export const renameEntry = (
  gameId: string,
  ownerId: string,
  input: ReturnType<typeof parseRename>,
) =>
  change(
    gameId,
    ownerId,
    { action: "rename", path: input.path, newPath: input.newPath },
    RENAME_SCRIPT,
    [input.path, input.newPath],
  );
export const makeFolder = (gameId: string, ownerId: string, input: { path: string }) =>
  change(gameId, ownerId, { action: "mkdir", path: input.path }, MKDIR_SCRIPT, [input.path]);
