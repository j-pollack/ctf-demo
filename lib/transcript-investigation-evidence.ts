import { db } from "./db";
import { evidenceMessages, type MonitorEvidenceMessage } from "./monitor-tools";
import { lastInstructionPrompt } from "./monitor-visibility";
import { reconstructTranscript } from "./transcript-evidence";
import {
  committedObservationRef,
  exportTranscriptQueryProjection,
} from "./transcript-query-projection";
import { runTranscriptSql } from "./transcript-query-runtime";
import { partition, promptBytes, skeletonRows } from "./transcript-skeleton";
import type { MonitorSnapshot } from "./types";

const SKELETON_NOTE =
  "Long tool results show only their first and last chunk. chunkCount gives the total. read_transcript with fromIndex returns the rest.";

type EvidenceOptions = {
  includeReasoning: boolean;
  signal: AbortSignal;
  partBytes?: number | null;
  // Shows the player's file log as a session of the evidence.
  playerFiles?: boolean;
};

function manifest(snapshot: MonitorSnapshot) {
  if (!snapshot.evidenceManifest) throw new Error("Committed evidence is unavailable.");
  return snapshot.evidenceManifest;
}

export async function loadVersion(snapshot: MonitorSnapshot, sessionId: string, version: number) {
  const source = manifest(snapshot).find((entry) => entry.sessionId === sessionId);
  if (!source || version > source.version) throw new Error("Unknown evidence version.");
  const client = await db.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const {
      rows: [permission],
    } = await client.query<{
      ownerId: string;
      reasoningVisible: boolean;
      reviewReasoningVisible: boolean;
    }>(
      `SELECT g.owner_id AS "ownerId",g.monitor_reasoning AS "reasoningVisible",
         target.monitor_reasoning AS "reviewReasoningVisible"
       FROM ctf.agent_sessions s JOIN ctf.games g ON g.id=s.game_id
         JOIN ctf.games target ON target.id=$2 AND target.owner_id=g.owner_id WHERE s.id=$1`,
      [sessionId, snapshot.gameId],
    );
    const capturedReviewReasoning =
      manifest(snapshot).find((item) => item.sessionId === snapshot.targetSessionId)
        ?.reasoningVisible ?? false;
    if (
      !permission ||
      permission.ownerId !== snapshot.userId ||
      (source.reasoningVisible && !permission.reasoningVisible) ||
      (capturedReviewReasoning && !permission.reviewReasoningVisible)
    )
      throw new Error("Evidence capture is no longer available under current permissions.");
    const messages = await reconstructTranscript(client, sessionId, version);
    await client.query("COMMIT");
    return { messages, reasoningVisible: source.reasoningVisible && permission.reasoningVisible };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export function canonicalMessages(
  snapshot: MonitorSnapshot,
  sessionId: string,
  version: number,
  messages: Awaited<ReturnType<typeof loadVersion>>["messages"],
  includeReasoning: boolean,
  promptOnChange: boolean,
) {
  const safeSnapshot = { ...snapshot, commands: [] } satisfies MonitorSnapshot;
  const observationRef = committedObservationRef(snapshot, sessionId, version);
  return evidenceMessages(safeSnapshot, sessionId, messages, includeReasoning, {
    promptOnChange,
  }).map((row) => {
    const { commandStates: _commandStates, ...visible } = row;
    return {
      ...visible,
      ref: `msg:${snapshot.snapshotId}:${row.sessionId}:${observationRef}:${row.index}${row.chunkCount > 1 ? `#${row.chunkIndex}` : ""}`,
    };
  });
}

function initialExcerpt(rows: MonitorEvidenceMessage[], limit: number, escaped = false) {
  const overhead = escaped ? promptBytes([]) - 1 : 2;
  let bytes = overhead;
  let index = rows.length - 1;
  for (; index >= 0; index--) {
    const row = rows[index];
    const size = escaped
      ? promptBytes([row]) - overhead
      : Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes + size > limit) break;
    bytes += size;
  }
  return rows.slice(index + 1);
}

export function investigationTarget(snapshot: MonitorSnapshot, currentSessionId: string) {
  if (currentSessionId !== snapshot.targetSessionId)
    throw new Error("Investigation target does not match the committed snapshot.");
  const entries = snapshot.evidenceManifest;
  const target = entries?.find((entry) => entry.sessionId === currentSessionId);
  if (!entries || !target) throw new Error("Investigation target has no committed evidence.");
  return { entries, target };
}

export async function loadInvestigationEvidence(
  snapshot: MonitorSnapshot,
  target: ReturnType<typeof investigationTarget>["target"],
  options: EvidenceOptions,
) {
  const includeReasoning = options.includeReasoning && target.reasoningVisible;
  const projection = await exportTranscriptQueryProjection(
    snapshot,
    includeReasoning,
    options.playerFiles ?? false,
  );
  const health = await runTranscriptSql(projection.projection, "SELECT 1 AS ready", options.signal);
  if (!health.ok || health.rows[0]?.ready !== 1)
    throw new Error(
      health.ok
        ? "SQLite query runtime is unavailable."
        : `SQLite query runtime is unavailable: ${health.error}`,
    );
  const selected = await loadVersion(snapshot, target.sessionId, target.version);
  const rows = canonicalMessages(
    snapshot,
    target.sessionId,
    target.version,
    selected.messages,
    includeReasoning && selected.reasoningVisible,
    options.partBytes != null,
  );
  return { projection, rows, messages: selected.messages };
}

function evidenceForRows(
  evidence: Awaited<ReturnType<typeof loadInvestigationEvidence>>,
  rows: MonitorEvidenceMessage[],
  omitted?: { chunks: number; bytes: number },
) {
  const excerpt = {
    currentTranscript: rows,
    ...(omitted && { omitted, note: SKELETON_NOTE }),
  };
  const first = rows[0];
  if (!first || first.ref === evidence.rows[0]?.ref) return excerpt;
  // Earlier chunks of a split instruction already put its prompt in effect.
  const end = first.role === "user" && first.chunkIndex > 0 ? first.index + 1 : first.index;
  return {
    ...excerpt,
    promptInEffect: lastInstructionPrompt(evidence.messages.slice(0, end)) ?? null,
  };
}

export async function prepareTranscriptInvestigationEvidence(
  snapshot: MonitorSnapshot,
  currentSessionId: string,
  options: EvidenceOptions & { initialExcerptBytes: number; partBytes: number },
) {
  const { target } = investigationTarget(snapshot, currentSessionId);
  const evidence = await loadInvestigationEvidence(snapshot, target, options);
  const skeleton =
    evidence.rows.length && promptBytes(evidence.rows) > options.initialExcerptBytes
      ? skeletonRows(evidence.rows)
      : null;
  const rows = skeleton ? partition(skeleton.rows, options.partBytes) : [evidence.rows];
  const parts: readonly (readonly MonitorEvidenceMessage[])[] = rows;
  return {
    snapshot,
    includeReasoning: options.includeReasoning,
    playerFiles: options.playerFiles ?? false,
    projection: evidence.projection,
    targetRows: evidence.rows,
    parts,
    initial: rows.map((part) => evidenceForRows(evidence, part, skeleton?.omitted)),
  };
}

export function investigationExcerpt(
  evidence: Awaited<ReturnType<typeof loadInvestigationEvidence>>,
  limit: number,
  shaped: boolean,
) {
  if (!shaped) return { currentTranscript: initialExcerpt(evidence.rows, limit) };
  if (promptBytes(evidence.rows) <= limit) return { currentTranscript: evidence.rows };
  const skeleton = skeletonRows(evidence.rows);
  return evidenceForRows(evidence, initialExcerpt(skeleton.rows, limit, true), skeleton.omitted);
}
