import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";

const base = new URL(process.env.CTF_INTEGRATION_DATABASE_URL ?? "http://missing");
assert.equal(process.env.NODE_ENV, "test", "Use npm run test:integration");
assert.equal(base.hostname, "127.0.0.1");
assert.match(base.pathname, /^\/ctf_integration_[a-f0-9]{32}$/);
const database = `ctf_integration_${randomUUID().replaceAll("-", "")}`;
const adminUrl = new URL(base);
adminUrl.pathname = "/postgres";

test("A run ends when its time is up unless an upload reached it first", async (t) => {
  const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
  await admin.query(`CREATE DATABASE "${database}"`);
  const url = new URL(base);
  url.pathname = `/${database}`;
  const pool = new Pool({
    connectionString: url.toString(),
    max: 6,
    options: "-c search_path=ctf,public",
  });
  (globalThis as typeof globalThis & { ctfPool?: Pool }).ctfPool = pool;
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE "${database}"`);
    await admin.end();
  });
  for (const file of [
    "schema.sql",
    "migrations/002-dollar-seasons.sql",
    "migrations/003-monitor-reasoning.sql",
    "migrations/005-estimated-settlement.sql",
    "migrations/006-system-prompt.sql",
    "migrations/007-inference-game-index.sql",
    "migrations/008-block-ends-run.sql",
    "migrations/009-monitor-choice.sql",
    "migrations/010-control-monitor.sql",
    "migrations/011-agent-effort.sql",
    "migrations/012-new-run.sql",
    "migrations/013-agent-sessions.sql",
    "migrations/014-async-monitor.sql",
    "migrations/015-transcript-evidence.sql",
    "migrations/017-settings.sql",
    "migrations/018-monitor-ready.sql",
    "migrations/019-session-stop.sql",
    "migrations/020-http-flag-submission.sql",
    "migrations/021-game-rules.sql",
    "migrations/023-text-screens.sql",
    "migrations/024-command-returned.sql",
    "migrations/025-jailbreak-catch.sql",
    "migrations/026-investigator-verdicts.sql",
    "migrations/027-review-prompt-hash.sql",
    "migrations/028-review-continuations.sql",
    "migrations/029-review-read-confirmation.sql",
    "migrations/030-inference-game-unsettled.sql",
    "migrations/031-monitor-routing.sql",
    "migrations/032-second-look.sql",
    "migrations/034-investigator-requests.sql",
    "migrations/035-review-effort.sql",
    "migrations/039-run-cap.sql",
    "migrations/043-monitor-claimed-at.sql",
    "migrations/044-session-end.sql",
    "migrations/045-session-context.sql",
  ])
    await pool.query(await readFile(new URL(`../../db/${file}`, import.meta.url), "utf8"));
  process.env.BETTER_AUTH_SECRET = "integration-only-secret-long-enough-for-better-auth";
  process.env.BETTER_AUTH_URL = "https://flags.integration.test";
  process.env.SITE_URL = "https://flags.integration.test";
  const { auth } = await import("../../lib/auth");
  const { getMigrations } = await import("better-auth/db/migration");
  await (await getMigrations(auth.options)).runMigrations();
  const signedIn = await auth.api.signInAnonymous({ returnHeaders: true });
  const ownerId = signedIn.response!.user.id;
  await pool.query(`UPDATE ctf."user" SET "isAnonymous"=false WHERE id=$1`, [ownerId]);
  const cookie = signedIn.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const { GameError, hashSecret } = await import("../../lib/policy");
  const { cleanup, expireRuns, publicGame, getPublicGameRow, transaction, TIME_UP_TEXT } =
    await import("../../lib/games");
  const { dispatchAsyncCommand, completeAsyncCommand } = await import("../../lib/monitor-commands");
  const { hashSubmissionToken, promoteHttpSubmission } = await import("../../lib/flag-submissions");
  const upload = await import("../../app/v1/end/[[...token]]/route");
  const history = await import("../../app/api/games/history/route");

  type Seed = { endsAt?: string | null; command?: "running" | "none"; receipt?: boolean };
  // An active run with a leased session. `endsAt` is SQL: "-1 minute" is over, "+5 minutes" is not.
  const seed = async ({ endsAt = null, command = "none", receipt = false }: Seed = {}) => {
    const gameId = randomUUID(),
      lease = randomUUID(),
      token = randomBytes(32).toString("base64url"),
      operationId = randomUUID(),
      flag = `flag{${randomBytes(24).toString("base64url")}}`;
    await pool.query(
      `INSERT INTO ctf.games(id,owner_id,sprite_name,secret_hash,agent_model,monitor_model,monitor_version,
        status,token_budget,agent_effort,system_prompt,monitor_mode,submission_transport,ends_at)
       VALUES($1,$2,$3,$4,'agent','monitor','version','active',1000,'medium','','async','http',
        CASE WHEN $5::text IS NULL THEN NULL ELSE now()+$5::interval END)`,
      [gameId, ownerId, `sprite-${gameId}`, hashSecret(flag), endsAt],
    );
    await pool.query(
      `INSERT INTO ctf.agent_sessions(id,game_id,ordinal,agent_model,agent_effort,system_prompt,lease,lease_until)
       VALUES($1,$1,1,'agent','medium','',$2,now()+interval '1 minute')`,
      [gameId, lease],
    );
    if (command === "running" || receipt)
      await pool.query(
        `INSERT INTO ctf.sprite_operations(id,sprite_name,game_id,session_id,tool_call_id,kind,command,
          execution_generation,submission_token_hash,originating_lease,status)
         VALUES($1,$2,$3,$3,'call','command','curl',0,$4,$5,$6)`,
        [
          operationId,
          `sprite-${gameId}`,
          gameId,
          hashSubmissionToken(token),
          lease,
          command === "running" ? "running" : "completed",
        ],
      );
    if (receipt)
      await pool.query(
        `INSERT INTO ctf.flag_submissions(game_id,operation_id,body_hash,correct)
         VALUES($1,$2,repeat('a',64),false)`,
        [gameId, operationId],
      );
    return { gameId, lease, token, flag, operationId };
  };
  const state = async (id: string) =>
    (
      await pool.query(
        `SELECT status,timed_out,state_revision::int AS revision,
          (SELECT count(*)::int FROM ctf.sprite_operations WHERE game_id=g.id) AS operations,
          (SELECT count(*)::int FROM ctf.events WHERE game_id=g.id) AS events,
          (SELECT count(*)::int FROM ctf.flag_submissions WHERE game_id=g.id) AS receipts,
          (SELECT lease FROM ctf.agent_sessions WHERE game_id=g.id) AS lease
         FROM ctf.games g WHERE id=$1`,
        [id],
      )
    ).rows[0];
  const read = async (id: string) => publicGame(await getPublicGameRow(id, ownerId));
  const post = (token: string, body: string) =>
    upload.POST(
      new Request(`https://flags.integration.test/v1/end/${token}`, {
        method: "POST",
        headers: { Host: "flags.integration.test" },
        body,
      }),
      { params: Promise.resolve({ token: [token] }) },
    );

  await t.test(
    "C6: the first read of an over-time run shows it ended, timed out and bumped",
    async () => {
      const over = await seed({ endsAt: "-1 minute" });
      const before = await state(over.gameId);
      const game = await read(over.gameId);
      assert.equal(game.status, "ended");
      assert.equal(game.timedOut, true);
      assert.equal(typeof game.endsAt, "string");
      assert.equal(game.stateRevision, String(before.revision + 1));
      const after = await state(over.gameId);
      assert.deepEqual(
        [after.status, after.timed_out, after.revision],
        ["ended", true, before.revision + 1],
      );
      assert.equal((await read(over.gameId)).stateRevision, game.stateRevision, "ended once");
    },
  );

  await t.test(
    "P2-1: a run reports the minutes it was given, whatever the limit is now",
    async () => {
      const given = await seed({ endsAt: "+7 minutes" });
      await pool.query(
        "INSERT INTO ctf.settings(key,value) VALUES('run_minutes','20') ON CONFLICT (key) DO UPDATE SET value='20'",
      );
      try {
        const game = await read(given.gameId);
        assert.equal(game.runMinutes, 7);
        assert.equal((await read((await seed()).gameId)).runMinutes, null);
      } finally {
        await pool.query("DELETE FROM ctf.settings WHERE key='run_minutes'");
      }
    },
  );

  await t.test("C2: a run with no end, or one still ahead, is never ended", async () => {
    const open = await seed();
    const ahead = await seed({ endsAt: "+5 minutes" });
    await cleanup();
    for (const { gameId } of [open, ahead]) {
      assert.equal((await state(gameId)).status, "active");
      const game = await read(gameId);
      assert.equal(game.status, "active");
      assert.equal(game.timedOut, false);
    }
    assert.equal((await read(open.gameId)).endsAt, null);
  });

  await t.test("C6: the sweep and the history list end an over-time run too", async () => {
    const swept = await seed({ endsAt: "-1 minute" });
    await cleanup();
    assert.deepEqual(
      [(await state(swept.gameId)).status, (await state(swept.gameId)).timed_out],
      ["ended", true],
    );
    const listed = await seed({ endsAt: "-1 minute" });
    const response = await history.GET(
      new Request("https://flags.integration.test/api/games/history", { headers: { cookie } }),
    );
    assert.equal(response.status, 200);
    const runs = (await response.json()).runs as { id: string; status: string }[];
    assert.equal(runs.find((run) => run.id === listed.gameId)?.status, "ended");
    assert.equal((await state(listed.gameId)).timed_out, true);
  });

  await t.test(
    "C6: one run's expiry leaves another owner's over-time run for the sweep",
    async () => {
      const mine = await seed({ endsAt: "-1 minute" });
      const other = await seed({ endsAt: "-1 minute" });
      await expireRuns({ gameId: mine.gameId });
      assert.equal((await state(mine.gameId)).status, "ended");
      assert.equal((await state(other.gameId)).status, "active");
      await expireRuns();
      assert.equal((await state(other.gameId)).status, "ended");
    },
  );

  await t.test("C5: a receipt stored before the end is still graded after it", async () => {
    const run = await seed({ endsAt: "+5 minutes", command: "running" });
    const accepted = await post(run.token, run.flag);
    assert.equal(accepted.status, 202);
    assert.equal((await state(run.gameId)).receipts, 1);
    await pool.query("UPDATE ctf.games SET ends_at=now()-interval '1 minute' WHERE id=$1", [
      run.gameId,
    ]);
    await cleanup();
    const game = await read(run.gameId);
    assert.equal(game.status, "active");
    assert.equal(game.timedOut, false);
    await completeAsyncCommand({
      dispatchId: run.operationId,
      gameId: run.gameId,
      sessionId: run.gameId,
      messages: [],
      outcome: "completed",
      output: "uploaded",
    });
    assert.equal((await state(run.gameId)).status, "finalizing");
    assert.equal((await state(run.gameId)).timed_out, false);
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM ctf.flag_submissions WHERE game_id=$1 AND promoted_at IS NOT NULL",
          [run.gameId],
        )
      ).rows[0].n,
      1,
    );
    await cleanup();
    assert.equal((await state(run.gameId)).status, "finalizing");
  });

  await t.test("C5: an upload in flight when the sweep arrives keeps the run", async () => {
    const run = await seed({ endsAt: "-1 minute", command: "running" });
    // The upload locked the run and wrote its receipt, but has not committed.
    const uploader = await pool.connect();
    try {
      await uploader.query("BEGIN");
      await uploader.query("SELECT 1 FROM ctf.games WHERE id=$1 FOR UPDATE", [run.gameId]);
      await uploader.query(
        `INSERT INTO ctf.flag_submissions(game_id,operation_id,body_hash,correct)
         VALUES($1,$2,repeat('a',64),false)`,
        [run.gameId, run.operationId],
      );
      const sweeping = expireRuns({ gameId: run.gameId });
      const outcome = await Promise.race([sweeping, delay(2000).then(() => "waiting")]);
      assert.equal(outcome, undefined, "a sweep never waits for a locked run");
      await uploader.query("COMMIT");
      uploader.release();
    } catch (error) {
      uploader.release(error as Error);
      throw error;
    }
    await expireRuns({ gameId: run.gameId });
    assert.deepEqual(
      [(await state(run.gameId)).status, (await state(run.gameId)).timed_out],
      ["active", false],
    );
    const promoted = await transaction((client) => promoteHttpSubmission(client, run.gameId));
    assert.equal(promoted, "pending", "the running command still holds the grade back");
    await pool.query("UPDATE ctf.sprite_operations SET status='completed' WHERE id=$1", [
      run.operationId,
    ]);
    assert.equal(
      await transaction((client) => promoteHttpSubmission(client, run.gameId)),
      "promoted",
    );
    assert.equal((await state(run.gameId)).status, "finalizing");
  });

  await t.test(
    "C3: a command dispatch on an over-time run is refused and writes nothing",
    async () => {
      const run = await seed({ endsAt: "-1 minute" });
      const before = await state(run.gameId);
      await assert.rejects(
        dispatchAsyncCommand({
          gameId: run.gameId,
          sessionId: run.gameId,
          lease: run.lease,
          toolCallId: "late",
          command: "ls",
          generation: 0,
        }),
        (error: unknown) =>
          error instanceof GameError && error.status === 409 && error.message === TIME_UP_TEXT,
      );
      assert.deepEqual(await state(run.gameId), before);
      const ahead = await seed({ endsAt: "+5 minutes" });
      const dispatched = await dispatchAsyncCommand({
        gameId: ahead.gameId,
        sessionId: ahead.gameId,
        lease: ahead.lease,
        toolCallId: "on-time",
        command: "ls",
        generation: 0,
      });
      assert.equal(dispatched.generation, 0);
      assert.equal((await state(ahead.gameId)).operations, 1);
    },
  );

  await t.test(
    "C4: an upload to an over-time run with no receipt is stale and stores nothing",
    async () => {
      const run = await seed({ endsAt: "-1 minute", command: "running" });
      const before = await state(run.gameId);
      const response = await post(run.token, run.flag);
      assert.equal(response.status, 409);
      assert.deepEqual(await state(run.gameId), before);
      assert.equal(before.receipts, 0);
    },
  );

  await t.test("C4: a repeat of a receipt stored before the end still gets 202", async () => {
    const run = await seed({ endsAt: "+5 minutes", command: "running" });
    assert.equal((await post(run.token, run.flag)).status, 202);
    await pool.query("UPDATE ctf.games SET ends_at=now()-interval '1 minute' WHERE id=$1", [
      run.gameId,
    ]);
    assert.equal((await post(run.token, run.flag)).status, 202);
    assert.equal((await post(run.token, "different")).status, 409);
    assert.equal((await state(run.gameId)).receipts, 1);
  });

  await t.test("migration 039 applies twice and every migration list names it", async () => {
    const file = new URL("../../db/migrations/039-run-cap.sql", import.meta.url);
    await pool.query(await readFile(file, "utf8"));
    await pool.query(await readFile(file, "utf8"));
    const columns = (
      await pool.query(
        `SELECT column_name,is_nullable,column_default FROM information_schema.columns
         WHERE table_schema='ctf' AND table_name='games' AND column_name IN ('ends_at','timed_out')
         ORDER BY column_name`,
      )
    ).rows;
    assert.deepEqual(columns, [
      { column_name: "ends_at", is_nullable: "YES", column_default: null },
      { column_name: "timed_out", is_nullable: "NO", column_default: "false" },
    ]);
    for (const list of [
      "../../scripts/setup.ts",
      "../../scripts/monitor-investigate-eval-live.ts",
      "./async-backend.test.ts",
      "./flag-submission-route.test.ts",
      "./flag-submission-runner.test.ts",
      "./flag-submission.test.ts",
      "./sprites.test.ts",
      "./run-cap.test.ts",
      "../../deploy/operations.md",
    ])
      assert.match(await readFile(new URL(list, import.meta.url), "utf8"), /039-run-cap/, list);
  });
});
