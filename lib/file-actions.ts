import { createHash } from "node:crypto";
import { PLAYER_FILE_MONITOR_VERSIONS } from "./control";
import { db } from "./db";
import { OVER_TIME, transaction } from "./games";
import { FILES_UNAVAILABLE_TEXT } from "./file-messages";
import { GameError } from "./policy";

// The player's file viewer logs every action it runs for the monitor. A row is committed before
// the sandbox call, under the run's row lock, and completed after it.
export type FileAction = "list" | "read" | "save" | "create" | "delete" | "rename" | "mkdir";
export type ActionResult =
  | "ok"
  | "missing"
  | "denied"
  | "invalid"
  | "conflict"
  | "caught"
  | "failed";
export type ActionEntry = {
  action: FileAction;
  path: string;
  newPath?: string;
  // The full new text of a save or create.
  content?: string;
  // The sha256 of the bytes a save or create sends.
  contentSha256?: string;
};
export type ActionDone = {
  result: ActionResult;
  // A file's size for a read, the number of entries for a list.
  size?: number;
  // The sha256 of the text a read showed.
  sha256?: string;
};

export const FLAG_HIDDEN = "[flag hidden]";
export const FLAG_PATTERN = /flag\{[A-Za-z0-9_-]{32}\}/g;
export const MAX_LOG_BYTES = 1024 * 1024;
export const MAX_LOG_ROWS = 5000;
const LOG_FULL_TEXT = "This run’s file log is full, so no more file actions can run.";

// Every literal flag, whatever its hash, so a log reveals nothing about which one is real.
export const hideFlags = (text: string) => text.replaceAll(FLAG_PATTERN, FLAG_HIDDEN);
export const sha256Hex = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");

// What is stored: the paths and content with flag-shaped literals hidden. The hash stays that of
// the bytes the player sent.
export function loggedEntry(entry: ActionEntry) {
  return {
    action: entry.action,
    path: hideFlags(entry.path),
    newPath: entry.newPath === undefined ? null : hideFlags(entry.newPath),
    content: entry.content === undefined ? null : hideFlags(entry.content),
    contentSha256: entry.contentSha256 ?? null,
  };
}

// The serialized bytes of a row: its path, new path and content as UTF-8.
export const entryBytes = (entry: {
  path: string;
  newPath?: string | null;
  content?: string | null;
}) =>
  Buffer.byteLength(entry.path) +
  Buffer.byteLength(entry.newPath ?? "") +
  Buffer.byteLength(entry.content ?? "");

export const admitsAction = (log: { bytes: number; rows: number }, added: number) =>
  log.bytes + added <= MAX_LOG_BYTES && log.rows < MAX_LOG_ROWS;

const RESULTS: Record<number, ActionResult> = {
  400: "invalid",
  403: "denied",
  404: "missing",
  409: "conflict",
};
export const resultOfStatus = (status: number): ActionResult => RESULTS[status] ?? "failed";

// A run the viewer may act on, for a games row aliased `g`: active, in time, asynchronous, with
// its sandbox, stamped v19 or later (so that every action is logged for the monitor), and with no
// upload waiting to be graded. `version` is the placeholder that holds PLAYER_FILE_MONITOR_VERSIONS.
export const usableCondition = (version: string) =>
  `coalesce(g.status='active' AND NOT ${OVER_TIME} AND g.monitor_mode='async'
        AND g.sprite_deleted_at IS NULL AND g.monitor_version = ANY(${version}::text[])
        AND NOT EXISTS(SELECT 1 FROM ctf.flag_submissions r WHERE r.game_id=g.id AND r.promoted_at IS NULL),
        false)`;

// Admits one action and returns its row id. The run is locked first, so that two actions cannot
// both fit the log's last bytes, and the usability check is repeated under that lock.
export async function beginAction(gameId: string, entry: ActionEntry) {
  const logged = loggedEntry(entry);
  return transaction(async (client) => {
    const {
      rows: [run],
    } = await client.query<{ usable: boolean }>(
      `SELECT ${usableCondition("$2")} AS usable FROM ctf.games g WHERE g.id=$1 FOR UPDATE`,
      [gameId, PLAYER_FILE_MONITOR_VERSIONS],
    );
    if (!run?.usable) throw new GameError(FILES_UNAVAILABLE_TEXT, 409);
    const {
      rows: [log],
    } = await client.query<{ bytes: string; rows: number }>(
      `SELECT coalesce(sum(octet_length(path)+coalesce(octet_length(new_path),0)
          +coalesce(octet_length(content),0)),0)::text AS bytes, count(*)::int AS rows
       FROM ctf.player_file_actions WHERE game_id=$1`,
      [gameId],
    );
    if (!admitsAction({ bytes: Number(log.bytes), rows: log.rows }, entryBytes(logged)))
      throw new GameError(LOG_FULL_TEXT, 429);
    const {
      rows: [row],
    } = await client.query<{ id: string }>(
      `INSERT INTO ctf.player_file_actions(game_id,action,path,new_path,content,content_sha256,sent_at)
       VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()) RETURNING id::text`,
      [gameId, logged.action, logged.path, logged.newPath, logged.content, logged.contentSha256],
    );
    return row.id;
  });
}

export async function completeAction(id: string, done: ActionDone) {
  await db.query(
    `UPDATE ctf.player_file_actions
     SET returned_at=clock_timestamp(),result=$2,size=$3,content_sha256=coalesce($4,content_sha256)
     WHERE id=$1 AND returned_at IS NULL`,
    [id, done.result, done.size ?? null, done.sha256 ?? null],
  );
}
