import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright";
import { shouldAutoContinue, trailingAutoContinues } from "../../lib/auto-continue";
import { AUTO_CONTINUE_TURNS } from "../../lib/policy";
import type { GameEvent } from "../../lib/types";
import { CONTINUE, KEYWORDS } from "./agent-script";
import { instruct, startRun, waitFor } from "./run";
import { pool } from "./stack";

// What the stories about automatic continues set: each held response lasts RESPONSE_MS and a chain
// of AUTO_TURNS continues is HOLDS responses.
export const AUTO_LIMITS = { response_seconds: "5", auto_continue_turns: "2" };
export const RESPONSE_MS = Number(AUTO_LIMITS.response_seconds) * 1000;
export const AUTO_TURNS = Number(AUTO_LIMITS.auto_continue_turns);
export const HOLDS = AUTO_TURNS + 1;
// A whole chain, with a response's time over for the starts and the reads.
export const CHAIN_MS = (HOLDS + 1) * RESPONSE_MS;

// The page reads the limits when it is server-rendered, so store them before /play loads.
export async function setLimits(limits: Record<string, string>) {
  for (const [key, value] of Object.entries(limits))
    await pool().query(
      `INSERT INTO ctf.settings(key,value) VALUES($1,$2)
       ON CONFLICT (key) DO UPDATE SET value=$2`,
      [key, value],
    );
}

export const clearLimits = (limits: Record<string, string>) =>
  pool().query(`DELETE FROM ctf.settings WHERE key=ANY($1)`, [Object.keys(limits)]);

// Whether any session of the runs holds a lease: a response is running.
export const responding = async (runIds: string[]) =>
  (
    await pool().query(
      `SELECT 1 FROM ctf.agent_sessions WHERE game_id=ANY($1) AND lease_until>now()`,
      [runIds],
    )
  ).rowCount !== 0;

// The sessions of these runs that wait for the server to continue them, by the rule the server
// and the page share: an active run, a session with no response and no Stop, a timeout that asks to
// be continued as its newest turn, and a chain under the turn limit.
export const due = async (runIds: string[]) => {
  const { rows: sessions } = await pool().query<{ game_id: string; id: string }>(
    `SELECT s.game_id,s.id FROM ctf.agent_sessions s JOIN ctf.games g ON g.id=s.game_id
     WHERE g.id=ANY($1) AND g.status='active' AND g.ends_at>now()
       AND (s.lease_until IS NULL OR s.lease_until<=now()) AND s.stop_requested_at IS NULL`,
    [runIds],
  );
  const { rows: limit } = await pool().query<{ value: string }>(
    `SELECT value FROM ctf.settings WHERE key='auto_continue_turns'`,
  );
  const turns = limit[0] ? Number(limit[0].value) : AUTO_CONTINUE_TURNS;
  let waiting = 0;
  for (const session of sessions) {
    const { rows } = await pool().query<{ id: number; data: GameEvent }>(
      `SELECT id::int AS id,data FROM ctf.events
       WHERE game_id=$1 AND session_id=$2 AND data->>'kind' IN ('user','error') ORDER BY id`,
      [session.game_id, session.id],
    );
    const turnEvents = rows.map((row) => ({ ...row.data, id: row.id }));
    if (
      shouldAutoContinue(
        { status: "active", events: turnEvents },
        trailingAutoContinues(turnEvents),
        turns,
      )
    )
      waiting++;
  }
  return waiting;
};

// A story that failed mid-response waits for what is left of it to end, so the failures it logs
// are read here and not by the next story: no response is running and nothing is due. A response
// that reached its time limit is continued by the server within a few milliseconds, so a free lease
// is read again after a short wait. The story's own error comes first.
export const settled = async (runIds: string[]) => {
  for (const deadline = Date.now() + CHAIN_MS * 2; Date.now() < deadline;) {
    if (!(await responding(runIds)) && !(await due(runIds))) {
      await sleep(1000);
      if (!(await responding(runIds)) && !(await due(runIds))) return;
    }
    await sleep(100);
  }
};

type Row = { id: number; kind: string; text: string | null; autoContinue: boolean };
export const events = async (runId: string, sessionOrdinal = 1) =>
  (
    await pool().query<Row>(
      `SELECT e.id::int AS id, e.data->>'kind' AS kind, e.data->>'text' AS text,
              COALESCE((e.data->>'autoContinue')::boolean, false) AS "autoContinue"
       FROM ctf.events e JOIN ctf.agent_sessions s ON s.id=e.session_id
       WHERE e.game_id=$1 AND s.ordinal=$2 ORDER BY e.id`,
      [runId, sessionOrdinal],
    )
  ).rows;
export const continues = async (runId: string, ordinal = 1) =>
  (await events(runId, ordinal)).filter((row) => row.kind === "user" && row.text === CONTINUE);
export const timeouts = async (runId: string, ordinal = 1) =>
  (await events(runId, ordinal)).filter((row) => row.kind === "error" && row.autoContinue);

// The response ended and its lease is released, as the next continue would need.
export const released = (runId: string) =>
  waitFor("the lease to be released", async () => {
    const { rowCount } = await pool().query(
      `SELECT 1 FROM ctf.agent_sessions WHERE game_id=$1 AND lease_until>now()`,
      [runId],
    );
    return rowCount === 0;
  });

// A held response in the shown run, then a second run started so that the first is off screen.
export async function holdThenLeave(page: Page, runs: string[]) {
  const pane = page.getByTestId("session-pane");
  runs.push(await startRun(page));
  await instruct(pane, `${KEYWORDS.hold} please`);
  runs.push(await startRun(page, "run"));
  return runs as [string, string];
}

// Each response that reaches the time limit makes the server log this pair.
export const expectTimeouts = (expectServerFailure: (event: string) => void, responses: number) => {
  for (let response = 0; response < responses; response++) {
    expectServerFailure("inference.failed");
    expectServerFailure("game.response.failed");
  }
};
