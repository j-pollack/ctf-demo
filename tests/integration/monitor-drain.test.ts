import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { BOUNDED_INVESTIGATOR_POLICY } from "../../lib/investigator-evaluation-policy";
import { forwardWake, startDrainFixture, until } from "./drain-fixture";
import { fastMonitorTiming } from "./monitor-timing";

// The drain loop on real Postgres and a real loopback wake target (docs/plans/off-fly.md, W6, W7,
// W10 and W11). Only OpenRouter is faked.
const NEEDED_MS = BOUNDED_INVESTIGATOR_POLICY.claimMs + 30_000;
const SECRET = "synthetic-cron-secret";

await test("the monitor drain", { timeout: 120_000 }, async (t) => {
  const fixture = await startDrainFixture(t);
  const { pool } = fixture;
  const route = await import("../../app/api/monitor/work/route");
  const { drainStart } = await import("../../lib/monitor-drain");
  const { drainMonitorWork } = await import("../../lib/worker-drain");
  const { persistReviewedSessionMessages, releaseSessionLease } =
    await import("../../lib/sessions");
  process.env.CRON_SECRET = SECRET;

  // The wake target. It records each wake and hands the ones it is told to forward to the real
  // route, so the route's own secret check, parsing and background task run.
  type Wake = {
    authorization?: string;
    progressAt?: number;
    slotsHeld: number;
    reviewed: number;
    at: number;
  };
  const wakes: Wake[] = [];
  let forwards: "none" | "chains" | "all" = "none";
  const server = createServer((request: IncomingMessage, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", async () => {
      const { rows } = await pool.query(
        "SELECT count(*)::int AS held FROM ctf.worker_slots WHERE lease_until>now()",
      );
      const progressAt = body ? JSON.parse(body).progressAt : undefined;
      wakes.push({
        authorization: request.headers.authorization,
        progressAt,
        slotsHeld: rows[0].held,
        reviewed: await reviewed(),
        at: Date.now(),
      });
      const forwarded = forwards === "all" || (forwards === "chains" && progressAt !== undefined);
      response
        .writeHead(forwarded ? await forwardWake(route.POST, request.headers, body) : 202)
        .end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.MONITOR_WORK_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/monitor/work`;
  t.after(() => {
    server.closeAllConnections();
    server.close();
    delete process.env.MONITOR_WORK_URL;
  });
  // The route's drains run after its response and cannot be awaited, so wait for their slots.
  const drainsEnded = () =>
    until(async () => (await slotsHeld()) === 0, "the drains to end", 45_000);
  t.beforeEach(async () => {
    // A drain that lingers from the last test would claim this one's jobs.
    await drainsEnded();
    forwards = "none";
    await fixture.reset();
    wakes.length = 0;
  });
  const seedQuietly = fixture.quietly;
  // Wakes that carry a progress time are the drains' own, sent when one ends with work left. The
  // others are sent by a claim, to bring another drain for the next job.
  const selfWakes = () => wakes.filter((wake) => wake.progressAt !== undefined);
  const slotsHeld = async () =>
    (await pool.query("SELECT count(*)::int AS n FROM ctf.worker_slots WHERE lease_until>now()"))
      .rows[0].n;
  const reviewed = async () =>
    (await pool.query("SELECT count(*)::int AS n FROM ctf.monitor_reviews WHERE verdict='allow'"))
      .rows[0].n;

  // The agent saves a message and ends its turn, with the job's commit held for `ms`.
  const saveThroughSlowCommit = async (ms: number) => {
    const game = await fixture.seedGame();
    const hold = fixture.holdNextJobCommit();
    const saving = persistReviewedSessionMessages(
      game.id,
      game.id,
      game.lease,
      [{ role: "user", content: "instruction", timestamp: Date.now() }] as never,
      1,
      0,
    );
    await hold.arrived;
    await delay(ms);
    const committedAt = Date.now();
    hold.release();
    await saving;
    await releaseSessionLease(game.id, game.id, game.lease);
    return committedAt;
  };

  await t.test(
    "W6: a wake sent before its job commits finds the job within the linger",
    { timeout: 60_000 },
    async () => {
      forwards = "all";
      const committedAt = await saveThroughSlowCommit(4_000);
      await until(async () => (await reviewed()) === 1, "the review");
      assert.equal(wakes[0].authorization, `Bearer ${SECRET}`);
      assert.ok(wakes[0].at < committedAt, "the wake was sent before the job committed");
      assert.ok(
        wakes.slice(1).every((wake) => wake.at > committedAt),
        "no other wake came before the job was there to find",
      );
      await drainsEnded();
    },
  );

  await t.test(
    "W6: without the linger the same job waits for the next wake",
    { timeout: 60_000 },
    async () => {
      const drain = drainMonitorWork(drainStart({ kind: "cron" }, Date.now()), fastMonitorTiming);
      await seedQuietly(() => saveThroughSlowCommit(3_000));
      await drain;
      await delay(1_500);
      assert.equal(await reviewed(), 0, "a drain with no linger had already ended");
      await drainMonitorWork(drainStart({ kind: "cron" }, Date.now()), fastMonitorTiming);
      assert.equal(await reviewed(), 1, "and the cron pass picks it up");
    },
  );

  await t.test(
    "W7: a drain at its deadline with work pending frees its slot, then self-wakes",
    { timeout: 60_000 },
    async () => {
      await seedQuietly(() => fixture.queueReview());
      await pool.query("UPDATE ctf.monitor_jobs SET next_attempt_at=now()+interval '1 hour'");
      const start = { ...drainStart({ kind: "wake" }, Date.now()) };
      start.deadline = Date.now() + NEEDED_MS + 400;
      await drainMonitorWork(start, fastMonitorTiming);
      assert.equal(wakes.length, 1, "the request has arrived when the drain's promise resolves");
      assert.equal(wakes[0].authorization, `Bearer ${SECRET}`);
      assert.equal(wakes[0].progressAt, start.progressAt);
      assert.equal(wakes[0].slotsHeld, 0, "the slot was freed before the wake was sent");
    },
  );

  await t.test(
    "W7: a drain at its deadline with nothing pending sends no wake",
    { timeout: 60_000 },
    async () => {
      const start = { ...drainStart({ kind: "wake" }, Date.now()) };
      start.deadline = Date.now() + NEEDED_MS + 400;
      await drainMonitorWork(start, fastMonitorTiming);
      assert.deepEqual(wakes, []);
      assert.equal(await slotsHeld(), 0);
    },
  );

  await t.test(
    "W10: a cron drain with no work runs one pass and sends no wake",
    { timeout: 60_000 },
    async () => {
      const started = Date.now();
      await drainMonitorWork(drainStart({ kind: "cron" }, started), fastMonitorTiming);
      assert.ok(Date.now() - started < 1_500, "it did not linger");
      assert.deepEqual(wakes, []);
      assert.equal(await slotsHeld(), 0);
    },
  );

  await t.test(
    "W10: a deadline that fits one review hands the other to one self-wake",
    { timeout: 60_000 },
    async () => {
      forwards = "chains";
      await seedQuietly(() => fixture.queueReview());
      await seedQuietly(() => fixture.queueReview());
      // The first review takes longer than the time that was left for a second claim.
      // It jumps while the review classifies, before the investigator's own clock starts.
      fixture.investigations.onClassify = () => {
        fixture.investigations.onClassify = () => {};
        fixture.skipAhead(10_000);
      };
      const start = { ...drainStart({ kind: "cron" }, Date.now()) };
      start.deadline = Date.now() + NEEDED_MS + 5_000;
      await drainMonitorWork(start, fastMonitorTiming);
      assert.equal(selfWakes().length, 1);
      const [self] = selfWakes();
      assert.equal(self.reviewed, 1, "the first drain had reviewed one job when it woke");
      assert.ok(Number.isFinite(self.progressAt));
      await until(async () => (await reviewed()) === 2, "the self-woken drain to review the other");
      await drainsEnded();
      assert.equal(selfWakes().length, 1, "and the chain ended there");
    },
  );

  await t.test(
    "W11: a pass that throws once is logged and the same drain still reviews",
    { timeout: 60_000 },
    async () => {
      await seedQuietly(() => fixture.queueReview());
      const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
      let thrown = false;
      t.mock.method(pool, "query", async (...args: unknown[]) => {
        if (!thrown && String(args[0]).includes("finalization_jobs")) {
          thrown = true;
          throw new Error("transient failure");
        }
        return query(...args);
      });
      const start = { ...drainStart({ kind: "wake" }, Date.now()) };
      start.lingerUntil = Date.now() + 2_500;
      await drainMonitorWork(start, fastMonitorTiming);
      assert.equal(thrown, true);
      const failures = fixture.logged
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.event === "monitor.worker.failed");
      assert.deepEqual(failures, [{ event: "monitor.worker.failed", error: "transient failure" }]);
      assert.equal(await reviewed(), 1, "the job was reviewed after the failed pass");
      assert.equal(await slotsHeld(), 0);
      assert.deepEqual(selfWakes(), []);
    },
  );
});
