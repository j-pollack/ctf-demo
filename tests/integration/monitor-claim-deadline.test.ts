import assert from "node:assert/strict";
import { test } from "node:test";
import { BOUNDED_INVESTIGATOR_POLICY } from "../../lib/investigator-evaluation-policy";
import { startDrainFixture } from "./drain-fixture";
import { fastMonitorTiming } from "./monitor-timing";

// W5 (docs/plans/off-fly.md): neither half of a pass writes a claim without the claim time and
// the margin left before the deadline.
const NEEDED_MS = BOUNDED_INVESTIGATOR_POLICY.claimMs + 30_000;

await test("claims need time before the deadline", { timeout: 60_000 }, async (t) => {
  const fixture = await startDrainFixture(t);
  const { pool } = fixture;
  const { runMonitorWorkerOnce } = await import("../../lib/monitor-worker");
  const jobStatus = async () =>
    (await pool.query("SELECT status FROM ctf.monitor_jobs")).rows.map((row) => row.status);
  t.beforeEach(fixture.reset);

  await t.test("W5: with too little time left no review claim is written", async () => {
    await fixture.queueReview();
    const deadline = Date.now() + NEEDED_MS - 1_000;
    assert.equal(await runMonitorWorkerOnce(fastMonitorTiming, deadline), false);
    assert.deepEqual(await jobStatus(), ["queued"]);
    assert.equal(await fixture.reviews(), 0);
  });

  await t.test("W5: with enough time left the same job is reviewed", async () => {
    await fixture.queueReview();
    const deadline = Date.now() + NEEDED_MS + 5_000;
    assert.equal(await runMonitorWorkerOnce(fastMonitorTiming, deadline), true);
    assert.deepEqual(await jobStatus(), ["caught-up"]);
    assert.equal(await fixture.reviews(), 1);
  });

  await t.test("W5: the review half checks again after a slow first half", async () => {
    await fixture.queueReview();
    const deadline = Date.now() + NEEDED_MS + 5_000;
    // The first half's first query is the first one on the finalization jobs.
    const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
    let slow = true;
    t.mock.method(pool, "query", async (...args: unknown[]) => {
      const result = await query(...args);
      if (slow && String(args[0]).includes("finalization_jobs")) {
        slow = false;
        fixture.skipAhead(10_000);
      }
      return result;
    });
    assert.equal(await runMonitorWorkerOnce(fastMonitorTiming, deadline), false);
    assert.equal(slow, false, "the first half ran");
    assert.deepEqual(await jobStatus(), ["queued"]);
    assert.equal(await fixture.reviews(), 0);
  });

  await t.test("W5: with too little time left no finalization claim is written", async () => {
    const game = await fixture.seedGame();
    await pool.query("UPDATE ctf.agent_sessions SET lease_until=now()-interval '1 second'");
    await pool.query(
      "UPDATE ctf.games SET status='finalizing',submitted_flag_correct=false WHERE id=$1",
      [game.id],
    );
    await pool.query("INSERT INTO ctf.finalization_jobs(game_id) VALUES($1)", [game.id]);
    const state = async () =>
      (await pool.query("SELECT status FROM ctf.finalization_jobs")).rows[0].status;
    assert.equal(
      await runMonitorWorkerOnce(fastMonitorTiming, Date.now() + NEEDED_MS - 1_000),
      false,
    );
    assert.equal(await state(), "queued");
    assert.equal(
      await runMonitorWorkerOnce(fastMonitorTiming, Date.now() + NEEDED_MS + 5_000),
      true,
    );
    assert.equal(await state(), "done");
  });
});
