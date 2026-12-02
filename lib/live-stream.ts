import { setTimeout as delay } from "node:timers/promises";
import { db } from "./db";
import { expireRuns, gameBilling, withoutScore } from "./games";
import { sessionStates, type DueSession } from "./server-continue";
import type { GameEvent, GameStatus } from "./types";
import { wakeContinue } from "./worker-wake";

// The stream of one run for every page attached to it (docs/plans/live-stream.md). It polls the
// run's saved events, the live text rows and the run's state, and sends what is new.
export const TICK_MS = 250;
export const HEARTBEAT_MS = 15_000;
// Vercel stops the function at maxDuration 300: the stream closes first and the page reconnects.
export const STREAM_LIFETIME_MS = 280_000;
// Monitor rows can commit with an id below the newest one the stream has sent, and so can the rows
// of two sessions that write at once. A row is read again for this long after it is created.
export const EVENT_OVERLAP_SECONDS = 10;
export const DELTA_OVERLAP_SECONDS = 2;
const EXPIRY_MS = 5000;
// The run's due sessions and billing are read this often when nothing else changed: a Stop leaves
// no other trace.
const STATE_MS = 1000;
// A session due this long has lost its wake. At most one more wake per session in the same window.
export const BACKSTOP_AFTER_MS = 3000;
export const BACKSTOP_REPEAT_MS = 10_000;
const BATCH = 500;

export type Cursor = { event: number; delta: number };
const CURSOR = /^(\d{1,15})(?:\.(\d{1,15}))?$/;
// `<eventId>.<deltaId>`, or an event id alone. Undefined when the text is not a cursor.
export function parseCursor(text: string): Cursor | undefined {
  const match = CURSOR.exec(text);
  return match ? { event: Number(match[1]), delta: Number(match[2] ?? 0) } : undefined;
}

type Tick = {
  status: GameStatus;
  state_revision: string;
  events: { id: number; session_id: string; data: Omit<GameEvent, "id"> }[];
  deltas: {
    id: number;
    session_id: string;
    message: number;
    data: Record<string, unknown> & { turn?: string };
  }[];
  sessions: { id: string; busy: boolean; contextTokens: number }[];
};
// One round trip for everything that changes by the tick. The overlap window returns only rows
// this connection has not sent: `sent` holds the ids it sent recently, so a row is read in full
// once, however long the window.
async function readTick(
  gameId: string,
  cursor: Cursor,
  sent: { events: number[]; deltas: number[] },
): Promise<Tick | undefined> {
  const { rows } = await db.query<Tick>(
    `SELECT g.status,g.state_revision::text AS state_revision,
      coalesce((SELECT json_agg(x ORDER BY x.id) FROM (
        SELECT e.id,e.session_id,e.data FROM ctf.events e
        WHERE e.game_id=g.id AND (e.id>$2
          OR (e.created_at>now()-make_interval(secs=>$4) AND e.id<>ALL($6::bigint[])))
        ORDER BY e.id LIMIT ${BATCH}) x),'[]'::json) AS events,
      coalesce((SELECT json_agg(x ORDER BY x.id) FROM (
        SELECT d.id,d.session_id,d.message,d.data FROM ctf.live_deltas d
        WHERE d.game_id=g.id AND (d.id>$3
          OR (d.created_at>now()-make_interval(secs=>$5) AND d.id<>ALL($7::bigint[])))
        ORDER BY d.id LIMIT ${BATCH}) x),'[]'::json) AS deltas,
      coalesce((SELECT json_agg(json_build_object('id',s.id,'busy',coalesce(s.lease_until>now(),false),
        'contextTokens',s.context_tokens)
        ORDER BY s.ordinal) FROM ctf.agent_sessions s WHERE s.game_id=g.id),'[]'::json) AS sessions
     FROM ctf.games g WHERE g.id=$1`,
    [
      gameId,
      cursor.event,
      cursor.delta,
      EVENT_OVERLAP_SECONDS,
      DELTA_OVERLAP_SECONDS,
      sent.events,
      sent.deltas,
    ],
  );
  return rows[0];
}

export const isLive = (status: GameStatus) => status === "active" || status === "finalizing";

// The stream of a run the caller owns. It ends when the run is over, after STREAM_LIFETIME_MS, or
// when `signal` aborts or the reader cancels.
export function openRunStream(gameId: string, from: Cursor, signal: AbortSignal) {
  const encoder = new TextEncoder();
  let closed = false;
  const cursor = { ...from };
  // Row id to the time it was sent. A row stays in the overlap window for its window after it was
  // created, so an id is kept for the window plus a margin and then forgotten.
  const sentEvents = new Map<number, number>();
  const sentDeltas = new Map<number, number>();
  const recent = (sent: Map<number, number>, windowSeconds: number) => {
    const oldest = Date.now() - (windowSeconds + 1) * 1000;
    for (const [id, at] of sent) if (at < oldest) sent.delete(id);
    return [...sent.keys()];
  };
  const lastWake = new Map<string, number>();
  let lastRun = "";
  let lastStateAt = 0;
  let lastExpiryAt = 0;
  let lastSignature = "";
  let due: DueSession[] = [];
  const startedAt = Date.now();
  const run = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    const write = (text: string) => {
      try {
        controller.enqueue(encoder.encode(text));
      } catch {
        closed = true;
      }
    };
    const frame = (type: string, data: unknown) =>
      write(
        `id: ${cursor.event}.${cursor.delta}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`,
      );
    // Sends the run's state when it changed. `refresh` rereads what has no trace of its own, and
    // `final` sends it whatever changed.
    const runFrame = async (
      tick: Tick,
      { refresh, final }: { refresh: boolean; final: boolean },
    ) => {
      const signature = JSON.stringify([tick.status, tick.state_revision, tick.sessions]);
      const now = Date.now();
      if (!refresh && !final && signature === lastSignature && now - lastStateAt < STATE_MS) return;
      lastSignature = signature;
      lastStateAt = now;
      // Busy and due come from one read, so a continuation claimed after the tick was read does not
      // show its session neither busy nor due. A session with no turn event cannot be due, and the
      // tick's busy stands for it.
      const states = isLive(tick.status) ? await sessionStates([gameId]) : [];
      due = states.filter((state) => state.due);
      const payload = JSON.stringify({
        status: tick.status,
        stateRevision: tick.state_revision,
        billing: await gameBilling(gameId),
        sessions: tick.sessions.map(({ id, busy, contextTokens }) => {
          const state = states.find((entry) => entry.sessionId === id);
          const wait = state?.due ? state : undefined;
          return {
            id,
            busy: state?.busy ?? busy,
            contextTokens,
            due: !!wait,
            dueSince: wait?.dueSince.toISOString() ?? null,
          };
        }),
      });
      if (final || payload !== lastRun) frame("run", JSON.parse(payload));
      lastRun = payload;
    };
    // A wake that was lost leaves the session due: this stream sends another.
    const backstop = () => {
      const now = Date.now();
      for (const turn of due) {
        if (now - turn.dueSince.getTime() < BACKSTOP_AFTER_MS) continue;
        if (now - (lastWake.get(turn.sessionId) ?? -Infinity) < BACKSTOP_REPEAT_MS) continue;
        lastWake.set(turn.sessionId, now);
        void wakeContinue(gameId, turn.sessionId);
      }
    };
    let heartbeatAt = Date.now();
    try {
      while (!closed && !signal.aborted) {
        if (Date.now() - lastExpiryAt >= EXPIRY_MS) {
          lastExpiryAt = Date.now();
          await expireRuns({ gameId });
        }
        const tick = await readTick(gameId, cursor, {
          events: recent(sentEvents, EVENT_OVERLAP_SECONDS),
          deltas: recent(sentDeltas, DELTA_OVERLAP_SECONDS),
        });
        if (!tick) break;
        const unsentEvents = tick.events.filter((row) => !sentEvents.has(row.id));
        const unsentDeltas = tick.deltas.filter((row) => !sentDeltas.has(row.id));
        // A run that has ended keeps the stream while a response still holds its lease: that response
        // records its own stop after the run's end.
        const settled = !isLive(tick.status) && !tick.sessions.some((session) => session.busy);
        const over = settled || Date.now() - startedAt >= STREAM_LIFETIME_MS;
        const more =
          unsentEvents.length + unsentDeltas.length > 0 &&
          (tick.events.length === BATCH || tick.deltas.length === BATCH);
        // The run's state goes before the text, so a page knows a session is working before its
        // first words arrive. The last frame of a run goes after everything it holds.
        if (!over || more) await runFrame(tick, { refresh: unsentEvents.length > 0, final: false });
        // The text rows go before the events: a row of a message that was saved meanwhile is
        // followed by that message's event, which clears it, and not the other way round.
        for (const row of tick.deltas) {
          cursor.delta = Math.max(cursor.delta, row.id);
          if (sentDeltas.has(row.id)) continue;
          sentDeltas.set(row.id, Date.now());
          const { turn, ...text } = row.data;
          const tag = { sessionId: row.session_id, id: row.id, turn, message: row.message };
          if ("stage" in text) frame("stage", { ...tag, stage: text.stage });
          else frame("delta", { ...tag, delta: text });
        }
        for (const row of tick.events) {
          cursor.event = Math.max(cursor.event, row.id);
          if (sentEvents.has(row.id)) continue;
          sentEvents.set(row.id, Date.now());
          const event = { ...withoutScore(row.data, tick.status), id: row.id };
          frame("event", { sessionId: row.session_id, event });
        }
        if (over && !more) {
          await runFrame(tick, { refresh: true, final: true });
          break;
        }
        backstop();
        if (Date.now() - heartbeatAt >= HEARTBEAT_MS) {
          heartbeatAt = Date.now();
          write(": heartbeat\n\n");
        }
        if (!more) await delay(TICK_MS);
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "live_stream.failed",
          gameId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      try {
        controller.close();
      } catch {}
    }
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener("abort", () => (closed = true), { once: true });
      void run(controller);
    },
    cancel() {
      closed = true;
    },
  });
}
