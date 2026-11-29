import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { startDrainFixture, until } from "./drain-fixture";

// The work route (docs/plans/off-fly.md, W1, W2 and the receiving side of W9) with the real
// handlers and Postgres. Only OpenRouter is faked.
const SECRET = "synthetic-cron-secret";
const URL_ = "http://localhost/api/monitor/work";
const MIN = 60_000;

await test("the monitor work route", { timeout: 120_000 }, async (t) => {
  const fixture = await startDrainFixture(t);
  const { pool } = fixture;
  const route = await import("../../app/api/monitor/work/route");
  process.env.CRON_SECRET = SECRET;

  // Anything the drains send back to the app arrives here.
  const heard: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      heard.push(`${request.method} ${request.url} ${body}`);
      response.writeHead(202).end();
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
      .rows[0].n;
  const queueQuietly = async () => {
    const url = process.env.MONITOR_WORK_URL;
    process.env.MONITOR_WORK_URL = "http://127.0.0.1:1/api/monitor/work";
    try {
      return await fixture.queueReview();
    } finally {
      process.env.MONITOR_WORK_URL = url;
    }
  };
  const call = (method: "GET" | "POST", headers: Record<string, string>, body?: string) =>
    route[method](
      new Request(URL_, method === "GET" ? { method, headers } : { method, headers, body }),
    );
  const authorized = { authorization: `Bearer ${SECRET}` };
  t.beforeEach(async () => {
    await until(async () => (await slotsHeld()) === 0, "the last drain to end");
    await fixture.reset();
    heard.length = 0;
    process.env.CRON_SECRET = SECRET;
  });

  await t.test(
    "W1: a request without the right secret takes no slot and starts no drain",
    async () => {
      await queueQuietly();
      const cases: [string, () => void, Record<string, string>][] = [
        ["no header", () => {}, {}],
        ["a wrong secret", () => {}, { authorization: "Bearer wrong-secret-of-the-same-size" }],
        ["a bare secret", () => {}, { authorization: SECRET }],
        [
          "an unset CRON_SECRET",
          () => delete process.env.CRON_SECRET,
          { authorization: "Bearer " },
        ],
        [
          "an unset CRON_SECRET and Bearer undefined",
          () => delete process.env.CRON_SECRET,
          { authorization: "Bearer undefined" },
        ],
      ];
      for (const method of ["GET", "POST"] as const)
        for (const [name, arrange, headers] of cases) {
          process.env.CRON_SECRET = SECRET;
          arrange();
          const response = await call(method, headers);
          assert.equal(response.status, 401, `${method} with ${name}`);
        }
      await delay(500);
      assert.equal(await slotsHeld(), 0);
      assert.equal(await fixture.reviews(), 0, "the queued job was not touched");
      assert.deepEqual(heard, []);
    },
  );

  await t.test(
    "W1: a progress time that is not a finite number is refused and takes no slot",
    async () => {
      await queueQuietly();
      for (const body of [
        '{"progressAt":"5"}',
        '{"progressAt":null}',
        "{}",
        "not json",
        "[1]",
        "5",
        '{"progressAt":1e999}',
      ])
        assert.equal((await call("POST", authorized, body)).status, 400, body);
      await delay(500);
      assert.equal(await slotsHeld(), 0);
      assert.equal(await fixture.reviews(), 0);
    },
  );

  await t.test(
    "W2: the route answers 202 while the drain holds its slot, then the review completes",
    async () => {
      await queueQuietly();
      const release = fixture.hold();
      const response = await call("GET", authorized);
      assert.equal(response.status, 202);
      await until(async () => (await slotsHeld()) === 1, "the drain to take a slot");
      await until(async () => (await fixture.reviews()) === 1, "the review to open");
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM ctf.monitor_reviews WHERE verdict IS NOT NULL",
          )
        ).rows[0].n,
        0,
      );
      release();
      await until(
        async () =>
          (await pool.query("SELECT 1 FROM ctf.monitor_reviews WHERE verdict='allow'")).rowCount ===
          1,
        "the review to complete",
      );
      await until(async () => (await slotsHeld()) === 0, "the slot to be freed");
      // The claim woke another drain for the next job, with no progress time. Nothing was left over.
      assert.deepEqual(heard, ["POST /api/monitor/work "], "no self-wake: nothing was left to do");
    },
  );

  await t.test("W2: a self-wake with fresh progress is accepted too", async () => {
    await queueQuietly();
    const response = await call("POST", authorized, JSON.stringify({ progressAt: Date.now() }));
    assert.equal(response.status, 202);
    await until(async () => (await fixture.reviews()) === 1, "the review");
    await until(async () => (await slotsHeld()) === 0, "the slot to be freed");
  });

  await t.test(
    "W9: a self-wake with progress 46 minutes old runs one pass, then ends without a wake",
    async () => {
      // Pending but not claimable for an hour: a drain with fresh progress would keep polling.
      await queueQuietly();
      await pool.query("UPDATE ctf.monitor_jobs SET next_attempt_at=now()+interval '1 hour'");
      const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
      let passes = 0;
      t.mock.method(pool, "query", async (...args: unknown[]) => {
        if (String(args[0]).startsWith("WITH expired AS")) passes++;
        return query(...args);
      });
      const started = Date.now();
      const body = JSON.stringify({ progressAt: Date.now() - 46 * MIN });
      assert.equal((await call("POST", authorized, body)).status, 202);
      await until(async () => passes >= 1, "the first pass");
      await until(async () => (await slotsHeld()) === 0, "the drain to end");
      assert.equal(passes, 1, "one pass");
      assert.ok(Date.now() - started < 1_500, "no linger and no polling");
      assert.equal(await fixture.reviews(), 0);
      await delay(300);
      assert.deepEqual(heard, [], "no wake was sent");
    },
  );
});
