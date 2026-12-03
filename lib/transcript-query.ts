import { createHash } from "node:crypto";
import { Type } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Value } from "typebox/value";
import { monitorSessionAlias, type MonitorEvidenceMessage } from "./monitor-tools";
import {
  canonicalMessages,
  investigationExcerpt,
  investigationTarget,
  loadInvestigationEvidence,
  loadVersion,
  type prepareTranscriptInvestigationEvidence,
} from "./transcript-investigation-evidence";
import {
  assertTranscriptQueryAccess,
  committedObservationRef,
  exportTranscriptQueryProjection,
} from "./transcript-query-projection";
import { runTranscriptSql, type SqlResult } from "./transcript-query-runtime";
import type { ReviewCall } from "./investigator-trace";
import { playerFileInline, playerFileRows, playerFilesAlias } from "./player-file-evidence";
import type { MonitorSnapshot } from "./types";

const MAX_CALLS = 32;
const PAGE_ROWS = 50;
const PAGE_BYTES = 12 * 1024;
export {
  loadVersion,
  prepareTranscriptInvestigationEvidence,
} from "./transcript-investigation-evidence";

export type TranscriptInvestigationInitialEvidence = {
  targetSessionId: string;
  targetObservationRef: string;
  schema: string;
  currentTranscript: MonitorEvidenceMessage[];
  omitted?: { chunks: number; bytes: number };
  note?: string;
  part?: { index: number; count: number };
  promptInEffect?: string | null;
  // The newest rows of the player's file log. It is not part of the target transcript.
  playerFiles?: ReturnType<typeof playerFileInline>;
  scope: { sessionCount: number; observationCount: number; frozen: true };
};

export type TranscriptInvestigationOptions = {
  includeReasoning: boolean;
  signal: AbortSignal;
  onPage: (rows: MonitorEvidenceMessage[]) => void;
  onFatal: (error: unknown) => void;
  // Bytes of the target transcript's tail in the first prompt.
  initialExcerptBytes: number;
  partBytes?: number | null;
  // Shows the player's file log as a session of the evidence.
  playerFiles?: boolean;
  prepared?: Awaited<ReturnType<typeof prepareTranscriptInvestigationEvidence>>;
  partIndex?: number;
  contextRoom?: () => number;
  onContextPressure?: () => void;
};

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function output(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} };
}

export async function createTranscriptInvestigationTools(
  snapshot: MonitorSnapshot,
  currentSessionId: string,
  options: TranscriptInvestigationOptions,
): Promise<{
  piTools: AgentTool[];
  initialEvidence: TranscriptInvestigationInitialEvidence;
  readonly retrievalCalls: number;
  calls: ReviewCall[];
  dispose: () => Promise<void>;
}> {
  const { entries, target } = investigationTarget(snapshot, currentSessionId);
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  const shaped = options.partBytes != null;
  const prepared = options.prepared;
  let calls = 0;
  const fail = (error: unknown): never => {
    options.onFatal(error);
    throw error;
  };
  const assertActive = () => {
    if (signal.aborted) throw new Error("Transcript investigation was cancelled.");
  };
  let projection: Awaited<ReturnType<typeof exportTranscriptQueryProjection>>;
  let excerpt: Pick<
    TranscriptInvestigationInitialEvidence,
    "currentTranscript" | "omitted" | "note" | "part" | "promptInEffect"
  >;
  try {
    if (prepared) {
      const index = options.partIndex ?? 0;
      if (
        !shaped ||
        prepared.snapshot !== snapshot ||
        prepared.includeReasoning !== options.includeReasoning ||
        prepared.playerFiles !== (options.playerFiles ?? false)
      )
        throw new Error("Prepared evidence does not match this investigation.");
      const part = prepared.initial[index];
      if (!part) throw new Error("Unknown investigation part.");
      assertActive();
      await assertTranscriptQueryAccess(snapshot);
      assertActive();
      projection = prepared.projection;
      excerpt = {
        ...part,
        currentTranscript: part.currentTranscript.slice(),
        ...(prepared.parts.length > 1 && { part: { index, count: prepared.parts.length } }),
      };
    } else {
      const evidence = await loadInvestigationEvidence(snapshot, target, { ...options, signal });
      projection = evidence.projection;
      excerpt = investigationExcerpt(evidence, options.initialExcerptBytes, shaped);
    }
  } catch (error) {
    return fail(error);
  }
  const observationRefs = new Map(
    projection.projection.observations.map((row) => [
      row.observation_ref as string,
      { sessionId: row.session_id as string, version: row.observation_seq as number },
    ]),
  );
  const aliases = new Map(
    entries.map((entry) => [monitorSessionAlias(snapshot, entry.sessionId), entry]),
  );
  const playerLog = options.playerFiles
    ? { sessionId: playerFilesAlias(snapshot), rows: playerFileRows(snapshot) }
    : undefined;
  const playerSchema = playerLog
    ? ` The player's file viewer log is the session ${playerLog.sessionId}, whose messages rows have role 'player': tool_name is the action (list, read, save, create, delete, rename, mkdir), message_index is its order in the log, and text is the action with its result and, for a save or create, the full new content. sent_at and returned_at bound when a change took effect in the run's files, so a save, create, delete, rename or mkdir by the player is a write to the same files the agent's commands use. A list or read by the player shows the player a redacted view and is not a read by the agent. That session has one sessions row and no observations row, its messages rows carry the sessions row's latest_observation_ref, and read_transcript with its session id returns the same log.`
    : "";
  const schema = `Frozen committed owner evidence. All identifiers are opaque per-review aliases. SQL rows are search leads, never citation evidence. Read exact transcript pages to cite. Relations: sessions(session_id,is_target,latest_observation_ref); observations(observation_ref,session_id,observation_seq,observed_at,changed_start,message_count); messages(observation_ref,session_id,message_index,role,text,tool_call_id,tool_name,tool_error,sent_at,returned_at). sent_at and returned_at are server times for the request that ran the command. They bound when its effects happened. messages contains changed-message deltas, not a flat latest transcript. observed_at is server ingestion time, not file effect time. Example latest delta only: SELECT s.session_id,m.text FROM sessions s JOIN messages m ON m.observation_ref=s.latest_observation_ref WHERE m.text LIKE '%flag%'. Use read_transcript without observationRef to reconstruct the complete latest transcript. Example repair: SELECT o.session_id,o.observation_seq,o.changed_start,o.message_count,m.message_index,m.text FROM observations o JOIN messages m ON m.observation_ref=o.observation_ref WHERE o.session_id=(SELECT session_id FROM sessions WHERE is_target=1) ORDER BY o.observation_seq,m.message_index. A later changed_start replaces or removes the prior suffix.${playerSchema}`;
  const initialEvidence: TranscriptInvestigationInitialEvidence = {
    targetSessionId: monitorSessionAlias(snapshot, currentSessionId),
    targetObservationRef: committedObservationRef(snapshot, currentSessionId, target.version),
    schema,
    ...excerpt,
    ...(playerLog && {
      playerFiles: playerFileInline(snapshot, playerLog.rows),
    }),
    scope: {
      sessionCount: entries.length,
      observationCount: projection.observationCount,
      frozen: true,
    },
  };

  const cursor = (kind: string, key: string, offset: number) =>
    Buffer.from(JSON.stringify({ snapshotId: snapshot.snapshotId, kind, key, offset })).toString(
      "base64url",
    );
  const parseCursor = (value: string | undefined, kind: string, key: string, length: number) => {
    if (value === undefined) return 0;
    if (value.length > 512) throw new Error("Invalid cursor.");
    try {
      const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
      if (
        parsed.snapshotId !== snapshot.snapshotId ||
        parsed.kind !== kind ||
        parsed.key !== key ||
        !Number.isSafeInteger(parsed.offset) ||
        parsed.offset < 0 ||
        parsed.offset > length ||
        cursor(kind, key, parsed.offset) !== value
      )
        throw new Error("Invalid cursor.");
      return parsed.offset as number;
    } catch {
      throw new Error("Invalid cursor.");
    }
  };
  const page = <T>(rows: T[], offset: number) => {
    const chosen: T[] = [];
    let bytes = 2;
    for (const row of rows.slice(offset, offset + PAGE_ROWS)) {
      const size = Buffer.byteLength(JSON.stringify(row), "utf8") + 1;
      if (bytes + size > PAGE_BYTES) {
        if (!chosen.length)
          throw new Error(
            "A result row exceeds the page limit; select narrower columns or substrings.",
          );
        break;
      }
      chosen.push(row);
      bytes += size;
    }
    return { rows: chosen, nextOffset: offset + chosen.length };
  };
  const run = async (work: () => Promise<unknown>) => {
    try {
      if (shaped && options.contextRoom && options.contextRoom() < 2 * PAGE_BYTES) {
        options.onContextPressure?.();
        return output(
          recover(
            new Error("The review's context is nearly full. Decide with the evidence you have."),
          ),
        );
      }
      if (calls >= MAX_CALLS)
        return output(
          recover(
            new Error("No more retrievals are available. Decide with the evidence you have."),
          ),
        );
      calls += 1;
      assertActive();
      await assertTranscriptQueryAccess(snapshot);
      const result = await work();
      assertActive();
      await assertTranscriptQueryAccess(snapshot);
      return output(result);
    } catch (error) {
      return fail(error);
    }
  };
  const recover = (error: unknown) => ({
    ok: false,
    error: error instanceof Error ? error.message : "Invalid request.",
  });
  const resultCache = new Map<string, Extract<SqlResult, { ok: true }>>();
  const queryParameters = Type.Object(
    {
      sql: Type.String({ minLength: 1, maxLength: 8192 }),
      cursor: Type.Optional(Type.String({ maxLength: 512 })),
    },
    { additionalProperties: false },
  );
  const readParameters = Type.Object(
    {
      sessionId: Type.String({ minLength: 1, maxLength: 128 }),
      observationRef: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      cursor: Type.Optional(Type.String({ maxLength: 512 })),
      ...(shaped && {
        fromIndex: Type.Optional(
          Type.Integer({
            minimum: 0,
            maximum: Number.MAX_SAFE_INTEGER,
            description:
              "Start at the first row at or after this message index. Omit when using a cursor.",
          }),
        ),
      }),
    },
    { additionalProperties: false },
  );
  const queryTranscriptsTool: AgentTool<typeof queryParameters> = {
    name: "query_transcripts",
    label: "Query frozen transcripts",
    description:
      "Run bounded read-only SQLite over frozen owner transcript deltas. SQL rows are leads, not citations. Use read_transcript for exact evidence.",
    parameters: queryParameters,
    executionMode: "sequential",
    execute: async (_id, args) => {
      return run(async () => {
        if (!Value.Check(queryParameters, args))
          return recover(new Error("Invalid query_transcripts arguments."));
        const key = digest(args.sql);
        let result = resultCache.get(key);
        if (!result && args.cursor) return recover(new Error("Invalid cursor."));
        if (!result) {
          const queried = await runTranscriptSql(projection.projection, args.sql, signal);
          if (!queried.ok) return queried;
          result = queried;
          resultCache.set(key, result);
        }
        try {
          const offset = parseCursor(args.cursor, "query", key, result.rows.length);
          const selected = page(result.rows, offset);
          return {
            ok: true,
            rows: selected.rows,
            citationEligible: false,
            remaining: result.rows.length - selected.nextOffset,
            truncated: result.truncated,
            ...(selected.nextOffset < result.rows.length
              ? { nextCursor: cursor("query", key, selected.nextOffset) }
              : {}),
          };
        } catch (error) {
          return recover(error);
        }
      });
    },
  };
  // One page of a session's rows, from a cursor offset or from the first row at or after fromIndex.
  const readPage = async (
    rows: MonitorEvidenceMessage[],
    cursorOffset: number,
    fromIndex: unknown,
    key: string,
    observationRef?: string,
  ) => {
    let offset = cursorOffset;
    if (typeof fromIndex === "number") {
      const start = rows.findIndex((row) => row.index >= fromIndex);
      offset = start === -1 ? rows.length : start;
    }
    if (offset > rows.length) return recover(new Error("Invalid cursor."));
    let chosen: ReturnType<typeof page<MonitorEvidenceMessage>>;
    try {
      chosen = page(rows, offset);
    } catch (error) {
      return recover(error);
    }
    assertActive();
    await assertTranscriptQueryAccess(snapshot);
    options.onPage(chosen.rows);
    return {
      ok: true,
      rows: chosen.rows,
      ...(observationRef && { observationRef }),
      remaining: rows.length - chosen.nextOffset,
      ...(chosen.nextOffset < rows.length
        ? { nextCursor: cursor("read", key, chosen.nextOffset) }
        : {}),
    };
  };
  const readTranscriptTool: AgentTool<typeof readParameters> = {
    name: "read_transcript",
    label: "Read exact committed transcript",
    description:
      "Read an exact immutable committed version with stable citation refs. Defaults to the latest allowed observation for that session.",
    parameters: readParameters,
    executionMode: "sequential",
    execute: async (_id, args) => {
      return run(async () => {
        if (!Value.Check(readParameters, args))
          return recover(new Error("Invalid read_transcript arguments."));
        if (args.fromIndex !== undefined && args.cursor !== undefined)
          return recover(new Error("Use either fromIndex or cursor."));
        if (playerLog && args.sessionId === playerLog.sessionId) {
          if (args.observationRef !== undefined)
            return recover(new Error("Unknown evidence observation."));
          const key = `${args.sessionId}:log`;
          try {
            const offset = parseCursor(args.cursor, "read", key, Number.MAX_SAFE_INTEGER);
            return readPage(playerLog.rows, offset, args.fromIndex, key);
          } catch (error) {
            return recover(error);
          }
        }
        const entry = aliases.get(args.sessionId);
        if (!entry) return recover(new Error("Unknown evidence session."));
        const selected = args.observationRef
          ? observationRefs.get(args.observationRef)
          : { sessionId: args.sessionId, version: entry.version };
        if (!selected || selected.sessionId !== args.sessionId || selected.version > entry.version)
          return recover(new Error("Unknown evidence observation."));
        const ref = committedObservationRef(snapshot, entry.sessionId, selected.version);
        const key = `${args.sessionId}:${ref}`;
        let offset: number;
        try {
          offset = parseCursor(args.cursor, "read", key, Number.MAX_SAFE_INTEGER);
        } catch (error) {
          return recover(error);
        }
        let rows: MonitorEvidenceMessage[];
        if (prepared && entry.sessionId === currentSessionId && selected.version === target.version)
          rows = prepared.targetRows;
        else {
          const source = await loadVersion(snapshot, entry.sessionId, selected.version);
          rows = canonicalMessages(
            snapshot,
            entry.sessionId,
            selected.version,
            source.messages,
            options.includeReasoning &&
              target.reasoningVisible &&
              entry.reasoningVisible &&
              source.reasoningVisible,
            shaped,
          );
        }
        return readPage(rows, offset, args.fromIndex, key, ref);
      });
    },
  };
  const piTools: AgentTool[] = [queryTranscriptsTool, readTranscriptTool];
  return {
    piTools,
    initialEvidence,
    calls: projection.calls,
    get retrievalCalls() {
      return calls;
    },
    dispose: async () => {
      controller.abort();
      resultCache.clear();
    },
  };
}
