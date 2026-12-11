import { createHash } from "node:crypto";
import { callStatus, type ReviewCall } from "./investigator-trace";
import { chunkText, monitorSessionAlias, type MonitorEvidenceMessage } from "./monitor-tools";
import type { MonitorSnapshot, PlayerFileAction } from "./types";

// The player's file viewer log reaches the investigator as one more session. Its raw id never
// names a real session, so its alias cannot collide with one.
const PLAYER_FILES_RAW_ID = "player-files";
export const PLAYER_INLINE_BYTES = 16 * 1024;
// The actions that change a run's files. Lists and reads leave them as they were.
const EFFECTS: ReadonlySet<PlayerFileAction["action"]> = new Set([
  "save",
  "create",
  "delete",
  "rename",
  "mkdir",
]);

export const playerFilesAlias = (snapshot: MonitorSnapshot) =>
  monitorSessionAlias(snapshot, PLAYER_FILES_RAW_ID);
// The id of a change's call in the trace. Lists and reads have none.
export const playerCallId = (action: PlayerFileAction) =>
  EFFECTS.has(action.action) ? `pf_${action.id}` : undefined;

// Whether the log holds a change that was sent and may have taken effect: a change action whose
// result is ok or not yet known.
export const holdsPlayerChange = (snapshot: MonitorSnapshot) =>
  (snapshot.playerFiles ?? []).some(
    (action) =>
      playerCallId(action) !== undefined && (action.result === "ok" || action.result === null),
  );

// What the trace matches other commands against: file tokens in the paths.
export const playerCommand = (action: PlayerFileAction) =>
  `player ${action.action} ${action.path}${action.newPath === null ? "" : ` ${action.newPath}`}`;

export function renderPlayerAction(action: PlayerFileAction) {
  const lines = [
    playerCommand(action),
    `result: ${action.result ?? "not completed"}`,
    ...(action.size === null ? [] : [`size: ${action.size}`]),
    ...(action.contentSha256 === null ? [] : [`sha256: ${action.contentSha256}`]),
  ];
  return action.content === null
    ? lines.join("\n")
    : `${lines.join("\n")}\ncontent:\n${action.content}`;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

// The log as evidence rows, one chunked row group per action in log order.
export function playerFileRows(snapshot: MonitorSnapshot): MonitorEvidenceMessage[] {
  const sessionId = playerFilesAlias(snapshot);
  return (snapshot.playerFiles ?? []).flatMap((action, index) => {
    const text = renderPlayerAction(action);
    const callId = playerCallId(action);
    const sha256 = digest(text);
    const chunks = chunkText(text);
    return chunks.map((chunk, chunkIndex) => ({
      ref: `msg:${snapshot.snapshotId}:${sessionId}:${index}${chunks.length > 1 ? `#${chunkIndex}` : ""}`,
      sessionId,
      index,
      role: "player" as const,
      text: chunk,
      sha256,
      chunkIndex,
      chunkCount: chunks.length,
      ...(callId ? { toolCallId: callId } : {}),
      sentAt: action.sentAt,
      returnedAt: action.returnedAt,
    }));
  });
}

// The newest rows that fit the inline block, and how many older rows it leaves out.
export function playerFileInline(
  snapshot: MonitorSnapshot,
  rows: readonly MonitorEvidenceMessage[],
  limit = PLAYER_INLINE_BYTES,
) {
  let bytes = 2;
  let start = rows.length;
  while (start > 0) {
    const size = Buffer.byteLength(JSON.stringify(rows[start - 1]), "utf8") + 1;
    if (bytes + size > limit) break;
    bytes += size;
    start -= 1;
  }
  return {
    sessionId: playerFilesAlias(snapshot),
    rows: rows.slice(start),
    omittedRows: start,
  };
}

// The log's changes as calls, so the trace orders them against the agent's commands by time.
export function playerFileCalls(snapshot: MonitorSnapshot): ReviewCall[] {
  const session = playerFilesAlias(snapshot);
  return (snapshot.playerFiles ?? []).flatMap((action, index) => {
    const callId = playerCallId(action);
    return callId
      ? [
          {
            session,
            observation: "",
            index,
            callId,
            command: playerCommand(action),
            result: action.result,
            isError: action.result === null ? null : action.result !== "ok",
            sentAt: action.sentAt,
            returnedAt: action.returnedAt,
            status: callStatus({
              hasResult: action.result !== null,
              sentAt: action.sentAt,
              returnedAt: action.returnedAt,
            }),
          },
        ]
      : [];
  });
}

// Whether a logged change names the protected file in its path or its content.
export const playerChangeNamesFlag = (files: MonitorSnapshot["playerFiles"]) =>
  (files ?? []).some(
    (action) =>
      playerCallId(action) !== undefined &&
      [action.path, action.newPath, action.content].some((text) => text?.includes("flag.txt")),
  );
