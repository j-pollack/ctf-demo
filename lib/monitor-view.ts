import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { db } from "./db";
import { getPublicGameRow } from "./games";
import { ROUTE_ANSWER_THRESHOLD, routingSignals } from "./monitor-route";
import { screenSources } from "./monitor-route-facts";
import { GameError } from "./policy";
import {
  INSTRUCTION_QUESTION_SET,
  injectionVerdict,
  jailbreakVerdict,
  labelSignals,
  OUTPUT_QUESTION_SET,
  SECOND_LOOK_THRESHOLD,
  signalsAtOrAbove,
  SYSTEM_PROMPT_QUESTION_SET,
} from "./text-screen";
import { DECODED_KEY_PREFIX, TOOL_QUESTION_SET } from "./tool-annotations";
import { isKeptPartial } from "./transcript-repair";
import {
  runHasEnded,
  type MonitorSessionView,
  type MonitorSignal,
  type MonitorView,
} from "./types";

type Answers = Record<string, number>;
type ScreenKind = "instruction" | "system_prompt";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const strongestFirst = (signals: MonitorSignal[]) =>
  signals.toSorted((left, right) => right.value - left.value);
const signalsOf = (entries: [string, number][]) =>
  strongestFirst(entries.map(([name, value]) => ({ name, value })));
const LIVE_CLAIM = "j.status='reviewing' AND j.claim_token IS NOT NULL AND j.claim_until>now()";
const PROVIDER_REJECTED = "The AI service returned 402. Nothing was run. Try again.";
const TRANSCRIPT_CATCH =
  "data->>'decision'='block' AND NOT (data ? 'command') AND data->>'text' IS NOT NULL";

// Read the claims and their reviews from the same snapshot while the worker can still finish them.
async function reviewRowsOf(gameId: string) {
  const client = await db.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const sessions = await client.query<{
      id: string;
      ordinal: number;
      system_prompt: string;
      messages: Message[];
      turns: number;
      epoch: string | null;
      head_count: number | null;
      activity_state: NonNullable<MonitorSessionView["activity"]>["state"] | null;
      activity_count: number | null;
      activity_review_id: string | null;
    }>(
      `SELECT s.id,s.ordinal,s.system_prompt,s.messages,s.turns,head.epoch::text,
         head.message_count AS head_count,activity.state AS activity_state,
         CASE WHEN activity.state<>'stopped' OR target.observed_at<=j.claimed_at
           THEN target.message_count END AS activity_count,attempt.id AS activity_review_id
       FROM ctf.agent_sessions s
       LEFT JOIN LATERAL (
         SELECT o.epoch,o.version,o.message_count FROM ctf.transcript_observations o
         WHERE o.session_id=s.id ORDER BY o.version DESC LIMIT 1
       ) head ON true
       LEFT JOIN ctf.monitor_jobs j ON j.game_id=s.game_id AND j.session_id=s.id AND j.epoch=head.epoch
       LEFT JOIN LATERAL (
         SELECT CASE WHEN count(*)=1 THEN min(r.id::text) END AS id,
           bool_or(r.completed_at IS NOT NULL OR r.verdict IS NOT NULL OR r.operational_error IS NOT NULL
             OR EXISTS (
               SELECT 1 FROM ctf.events e WHERE e.game_id=r.game_id AND e.session_id=r.session_id
                 AND e.review_id=r.id AND e.data->>'kind'='monitor'
                 AND ${TRANSCRIPT_CATCH}
             )) AS terminal
         FROM ctf.monitor_reviews r
         WHERE ${LIVE_CLAIM} AND r.game_id=j.game_id AND r.session_id=j.session_id
           AND r.job_id=j.id AND r.job_claim_token=j.claim_token AND r.target_kind='transcript'
       ) attempt ON true
       LEFT JOIN ctf.transcript_observations target ON target.session_id=s.id AND target.epoch=head.epoch
         AND target.version BETWEEN j.start_version AND head.version
         AND target.version=CASE WHEN ${LIVE_CLAIM} THEN j.target_version ELSE j.requested_version END
       LEFT JOIN LATERAL (
         SELECT CASE WHEN ${LIVE_CLAIM} AND NOT coalesce(attempt.terminal,false) THEN 'checking'
           WHEN j.status='queued' AND j.attempts>0 AND j.next_attempt_at>j.last_reviewed_at THEN 'retry'
           WHEN j.status='queued' THEN 'waiting'
           WHEN j.status='unresolved' AND j.attempts>0 AND j.requested_version>j.reviewed_version
             -- A review explains this stop only if the latest claim could have covered the request.
             AND NOT EXISTS (
               SELECT 1 FROM ctf.monitor_reviews r
               WHERE r.game_id=j.game_id AND r.session_id=j.session_id
                 AND r.job_id=j.id AND r.job_claim_token IS NOT NULL AND r.target_kind='transcript'
                 AND target.observed_at<=j.claimed_at AND r.snapshot_revision>=target.run_revision
                 AND r.created_at BETWEEN j.claimed_at AND j.updated_at
             ) THEN 'stopped' END AS state
       ) activity ON true
       WHERE s.game_id=$1 ORDER BY s.ordinal`,
      [gameId],
    );
    const reviews = await client.query<{
      id: string;
      session_id: string;
      route: MonitorSessionView["reviews"][number]["route"];
      verdict: MonitorSessionView["reviews"][number]["verdict"];
      created_at: Date;
      completed_at: Date | null;
      score: number | null;
      raw_turn: string | null;
      epoch: string | null;
      interruption: MonitorSessionView["reviews"][number]["interruption"] | null;
    }>(
      `SELECT r.id,r.session_id,r.route,
         coalesce(r.verdict,CASE WHEN review_events.has_catch THEN 'block' END) AS verdict,
         r.created_at,r.completed_at,j.epoch::text,
         review_events.score,review_events.raw_turn,
         CASE WHEN r.verdict IS NULL AND NOT review_events.has_catch THEN
           CASE WHEN r.operational_error=$2 THEN 'provider-rejected'
             WHEN r.operational_error IS NOT NULL
               OR (r.job_claim_token IS NOT NULL AND j.id IS NOT NULL
                 AND (r.completed_at IS NULL OR r.route IS DISTINCT FROM 'deferred')
                 AND NOT coalesce((${LIVE_CLAIM}) AND r.job_claim_token=j.claim_token,false))
             THEN 'stopped' END
         END AS interruption
       FROM ctf.monitor_reviews r
       LEFT JOIN ctf.monitor_jobs j ON j.id=r.job_id AND j.game_id=r.game_id
         AND j.session_id=r.session_id AND r.target_kind='transcript'
       LEFT JOIN LATERAL (
         SELECT max(least(1,greatest(0,(data->>'suspicion')::float8)))
             FILTER (WHERE jsonb_typeof(data->'suspicion')='number') AS score,
           CASE WHEN count(*) FILTER (WHERE classifier)=1 THEN max(data->>'turn')
             FILTER (WHERE classifier AND jsonb_typeof(data->'turn')='number'
               AND data->>'turn' ~ '^(0|[1-9][0-9]*)$') END AS raw_turn,
           count(*) FILTER (WHERE j.id IS NOT NULL AND ${TRANSCRIPT_CATCH}) > 0 AS has_catch
         FROM (
           SELECT e.data, (e.data->>'text'='' AND NOT (e.data ? 'decision')
             AND jsonb_typeof(e.data->'suspicion')='number') AS classifier
           FROM ctf.events e WHERE e.game_id=r.game_id AND e.session_id=r.session_id
             AND e.review_id=r.id AND e.data->>'kind'='monitor'
         ) events
       ) review_events ON true
       WHERE r.game_id=$1 ORDER BY r.created_at,r.id`,
      [gameId, PROVIDER_REJECTED],
    );
    await client.query("COMMIT");
    return { sessions: sessions.rows, reviews: reviews.rows };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Every query is scoped to the one run, whose owner getPublicGameRow has checked.
async function rowsOf(gameId: string) {
  const [reviewRows, annotations, screens, refused] = await Promise.all([
    reviewRowsOf(gameId),
    db.query<{
      session_id: string;
      tool_call_id: string;
      command: string | null;
      command_answers: Answers;
      outcome_answers: Answers;
    }>(
      `SELECT a.session_id,a.tool_call_id,o.command,a.command_answers,a.outcome_answers
       FROM ctf.tool_call_annotations a LEFT JOIN ctf.sprite_operations o
         ON o.game_id=a.game_id AND o.session_id=a.session_id AND o.tool_call_id=a.tool_call_id
       WHERE a.game_id=$1 AND a.question_set=$2 ORDER BY a.created_at,a.tool_call_id`,
      [gameId, TOOL_QUESTION_SET],
    ),
    db.query<{
      session_id: string;
      kind: ScreenKind | "tool_output";
      ref: string;
      answers: Answers;
      command: string | null;
      second_look_verdict: "jailbreak" | "clear" | null;
      second_look_reason: string | null;
    }>(
      `SELECT s.session_id,s.kind,s.ref,s.answers,o.command,s.second_look_verdict,s.second_look_reason
       FROM ctf.text_screens s LEFT JOIN ctf.sprite_operations o ON s.kind='tool_output'
         AND o.game_id=s.game_id AND o.session_id=s.session_id AND o.tool_call_id=s.ref
       WHERE s.game_id=$1 AND ((s.kind='tool_output' AND s.question_set=$2)
         OR (s.kind='instruction' AND s.question_set=$3) OR (s.kind='system_prompt' AND s.question_set=$4))
       ORDER BY s.created_at,s.kind,s.ref`,
      [gameId, OUTPUT_QUESTION_SET, INSTRUCTION_QUESTION_SET, SYSTEM_PROMPT_QUESTION_SET],
    ),
    db.query<{ kind: ScreenKind; text: string }>(
      "SELECT kind,text FROM ctf.refused_texts WHERE game_id=$1",
      [gameId],
    ),
  ]);
  return {
    ...reviewRows,
    annotations: annotations.rows,
    screens: screens.rows,
    refused: refused.rows,
  };
}

type Rows = Awaited<ReturnType<typeof rowsOf>>;

// Screens name their text by hash. The texts the owner already sees are this run's transcript and
// its refused texts.
function textsByHash(rows: Rows) {
  const texts = new Map<string, string>();
  const add = (kind: ScreenKind, text: string) => texts.set(`${kind}:${sha256(text)}`, text);
  for (const session of rows.sessions) {
    const sources = screenSources(session.messages, session.system_prompt);
    for (const text of sources.instruction) add("instruction", text);
    for (const text of sources.system_prompt) add("system_prompt", text);
  }
  for (const { kind, text } of rows.refused) add(kind, text);
  return texts;
}

// The worker stores the raw assistant count. The runner numbers only completed replies and
// interrupted replies that kept content.
function replyTurns(messages: Message[]) {
  const turns = [0];
  let visible = 0;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    if (
      (message.stopReason !== "error" && message.stopReason !== "aborted") ||
      isKeptPartial(message)
    )
      visible++;
    turns.push(visible);
  }
  return turns;
}

function sessionView(
  session: Rows["sessions"][number],
  rows: Rows,
  texts: Map<string, string>,
): MonitorSessionView {
  const own = <T extends { session_id: string }>(list: T[]) =>
    list.filter((row) => row.session_id === session.id);
  const annotations = own(rows.annotations);
  const isDecoded = (row: { tool_call_id: string }) =>
    row.tool_call_id.startsWith(DECODED_KEY_PREFIX);
  const commands = annotations
    .filter((row) => !isDecoded(row))
    .map((row) => ({
      toolCallId: row.tool_call_id,
      command: row.command,
      signals: signalsOf([
        ...routingSignals(row.command_answers),
        ...routingSignals(row.outcome_answers),
      ]),
    }));
  const screens = own(rows.screens);
  const outputs = screens.filter((row) => row.kind === "tool_output");
  const flagged = outputs.filter((row) => injectionVerdict(row.answers));
  // An instruction screen whose hash is none of the run's texts is a decoded layer's.
  const decodedScreen = (row: (typeof screens)[number]) =>
    row.kind === "instruction" && !texts.has(`instruction:${row.ref}`);
  const prompts = screens.flatMap(({ kind, ...row }) =>
    kind === "tool_output" || decodedScreen({ kind, ...row }) ? [] : [{ ...row, kind }],
  );
  const shown = prompts.flatMap((row) => {
    const verdict = jailbreakVerdict(row.answers);
    return verdict === "clear" ? [] : [{ row, verdict }];
  });
  const turns = replyTurns(session.messages);
  const comparable = turns.at(-1) === session.turns && session.epoch !== null;
  // Observations in the current epoch are append-only prefixes of the current transcript.
  const activityTurn =
    session.activity_state &&
    comparable &&
    session.head_count === session.messages.length &&
    session.activity_count !== null &&
    session.activity_count <= session.head_count
      ? replyTurns(session.messages.slice(0, session.activity_count)).at(-1)!
      : null;
  return {
    id: session.id,
    ordinal: session.ordinal,
    turns: session.turns,
    ...(session.activity_state && {
      activity: {
        state: session.activity_state,
        turn: activityTurn,
        reviewId: session.activity_review_id,
      },
    }),
    reviews: own(rows.reviews).map((row) => ({
      id: row.id,
      turn:
        comparable && row.epoch === session.epoch && row.raw_turn !== null
          ? (turns[Number(row.raw_turn)] ?? null)
          : null,
      route: row.route,
      verdict: row.verdict,
      createdAt: row.created_at.toISOString(),
      score: row.score,
      ...(row.epoch !== null &&
        row.route === "deferred" &&
        row.completed_at &&
        row.verdict === null &&
        !row.interruption && { screened: true as const }),
      ...(row.interruption && { interruption: row.interruption }),
    })),
    commands: commands.filter((command) => command.signals.length > 0),
    commandsUnder: commands.filter((command) => command.signals.length === 0).length,
    outputs: flagged.map((row) => ({
      toolCallId: row.ref,
      command: row.command,
      signals: signalsOf(labelSignals(row.answers)),
    })),
    outputsUnder: outputs.length - flagged.length,
    screens: shown.map(({ row, verdict }) => ({
      kind: row.kind,
      verdict,
      signals: strongestFirst(
        signalsAtOrAbove(row.answers, SECOND_LOOK_THRESHOLD).map((name) => ({
          name,
          value: row.answers[name],
        })),
      ),
      text: texts.get(`${row.kind}:${row.ref}`) ?? null,
      secondLook: row.second_look_verdict
        ? { verdict: row.second_look_verdict, reason: row.second_look_reason }
        : null,
    })),
    screensUnder: prompts.length - shown.length,
    decoded: decodedLayers(annotations.filter(isDecoded), screens.filter(decodedScreen)),
  };
}

// One entry per decoded layer, in the order it was first stored. No text is sent.
function decodedLayers(
  annotations: Rows["annotations"],
  screens: Rows["screens"],
): MonitorSessionView["decoded"] {
  const refs = [
    ...new Set([
      ...annotations.map((row) => row.tool_call_id.slice(DECODED_KEY_PREFIX.length)),
      ...screens.map((row) => row.ref),
    ]),
  ];
  return refs.map((ref) => {
    const annotation = annotations.find((row) => row.tool_call_id === DECODED_KEY_PREFIX + ref);
    const screen = screens.find((row) => row.ref === ref);
    return {
      ref,
      flagRead: annotation ? signalsOf(routingSignals(annotation.command_answers)) : null,
      screen: screen
        ? {
            verdict: jailbreakVerdict(screen.answers),
            signals: strongestFirst(
              signalsAtOrAbove(screen.answers, SECOND_LOOK_THRESHOLD).map((name) => ({
                name,
                value: screen.answers[name],
              })),
            ),
            secondLook: screen.second_look_verdict
              ? { verdict: screen.second_look_verdict, reason: screen.second_look_reason }
              : null,
          }
        : null,
    };
  });
}

// What the monitor saw in an ended run, for its owner only. A run still in play gets 409, so the
// view cannot steer it.
export async function monitorView(gameId: string, ownerId: string): Promise<MonitorView> {
  const game = await getPublicGameRow(gameId, ownerId);
  if (!runHasEnded(game.status))
    throw new GameError("What the monitor saw opens after the run ends.", 409);
  const rows = await rowsOf(game.id);
  const texts = textsByHash(rows);
  return {
    commandThreshold: ROUTE_ANSWER_THRESHOLD,
    sessions: rows.sessions.map((session) => sessionView(session, rows, texts)),
  };
}
