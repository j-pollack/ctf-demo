import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright";
import { CONTINUE, KEYWORDS } from "./agent-script";
import { instruct, startRun, waitFor } from "./run";
import { pool } from "./stack";

// What the stories about automatic continues set: each held response lasts RESPONSE_MS and a chain
// of AUTO_TURNS continues is HOLDS responses.
export const AUTO_LIMITS = { response_seconds: "5", auto_continue_turns: "2" };
export const RESPONSE_MS = Number(AUTO_LIMITS.response_seconds) * 1000;
export const AUTO_TURNS = Number(AUTO_LIMITS.auto_continue_turns);
export const HOLDS = AUTO_TURNS + 1;
// A whole chain, with a response's time over for the starts and the polls.
export const CHAIN_MS = (HOLDS + 1) * RESPONSE_MS;
// How long the server waits after a response that reached its time limit before it continues the
// session itself, when no page has. A chain the server drives pays this wait between responses.
export const GRACE_MS = 5000;
export const SERVER_CHAIN_MS = CHAIN_MS + AUTO_TURNS * GRACE_MS;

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

// A story that failed mid-response waits for that response to end, so the failures it logs are
// read here and not by the next story. Nothing may be left to continue either: a response that
// reached its time limit is continued by the server once the grace has passed, so a free lease is
// read again after it. The story's own error comes first.
export const settled = async (runIds: string[]) => {
  for (const deadline = Date.now() + SERVER_CHAIN_MS + GRACE_MS; Date.now() < deadline;) {
    if (!(await responding(runIds))) {
      await sleep(GRACE_MS + 1000);
      if (!(await responding(runIds))) return;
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
