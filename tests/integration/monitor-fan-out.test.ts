import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { forwardWake, startDrainFixture, until } from "./drain-fixture";

// The reviews of one submission run in parallel (docs/plans/off-fly.md, P1 of the review of Part 1):
// a drain that claims a job wakes the route, so another drain, in another slot, claims the next one.
// Wakes reach the real route handler. Only OpenRouter is faked.
const SECRET = "synthetic-cron-secret";
const SLOTS = 4;

await test("parallel reviews", { timeout: 120_000 }, async (t) => {
  const fixture = await startDrainFixture(t);
  const { pool } = fixture;
  const route = await import("../../app/api/monitor/work/route");
  process.env.CRON_SECRET = SECRET;

  const wakes: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", async () => {
      wakes.push(body);
      response.writeHead(await forwardWake(route.POST, request.headers, body)).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.MONITOR_WORK_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/monitor/work`;
  t.after(() => {
    server.closeAllConnections();
    server.close();
    delete process.env.MONITOR_WORK_URL;
  });
  const slotsHeld = async () =>
    (await pool.query("SELECT count(*)::int AS n FROM ctf.worker_slots WHERE lease_until>now()"))
      .rows[0].n as number;

  await t.test("one wake reviews two queued jobs at the same time", async () => {
    await fixture.reset();
    await fixture.quietly(() => fixture.queueReview());
    await fixture.quietly(() => fixture.queueReview());
    const release = fixture.hold();
    try {
      const response = await route.POST(
        new Request("http://localhost/api/monitor/work", {
          method: "POST",
          headers: { authorization: `Bearer ${SECRET}` },
        }),
      );
      assert.equal(response.status, 202);
      await until(async () => (await slotsHeld()) >= 2, "two slots held at once", 8_000);
      await until(
        async () =>
          (
            await pool.query(
              "SELECT count(*)::int AS n FROM ctf.monitor_jobs WHERE status='reviewing'",
            )
          ).rows[0].n === 2,
        "both jobs to be under review at once",
        8_000,
      );
    } finally {
      release();
    }
    await until(
      async () =>
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM ctf.monitor_reviews WHERE verdict='allow'",
          )
        ).rows[0].n === 2,
      "both reviews to complete",
    );
    assert.ok((await slotsHeld()) <= SLOTS);
    // The drains linger for the wake's thirty seconds. The next test must not meet them.
    await until(async () => (await slotsHeld()) === 0, "the drains to end", 45_000);
  });

  await t.test("the fan-out stops at the four slots, and every job is still reviewed", async () => {
    await fixture.reset();
    for (let job = 0; job < 6; job++) await fixture.quietly(() => fixture.queueReview());
    const release = fixture.hold();
    try {
      await route.POST(
        new Request("http://localhost/api/monitor/work", {
          method: "POST",
          headers: { authorization: `Bearer ${SECRET}` },
        }),
      );
      await until(async () => (await slotsHeld()) === SLOTS, "all four slots held", 8_000);
      await delay(1_000);
      assert.equal(await slotsHeld(), SLOTS, "a fifth drain finds no slot");
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM ctf.monitor_jobs WHERE status='reviewing'",
          )
        ).rows[0].n,
        SLOTS,
      );
    } finally {
      release();
    }
    await until(
      async () =>
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM ctf.monitor_reviews WHERE verdict='allow'",
          )
        ).rows[0].n === 6,
      "all six reviews to complete",
      45_000,
    );
    await until(async () => (await slotsHeld()) === 0, "the drains to end", 45_000);
  });
});
