import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import { migrateFreshDatabase } from "../../scripts/monitor-investigate-eval-live";
import { closePool } from "./postgres";

// The leased drain slots (docs/plans/off-fly.md, W3 and W4) against real Postgres.
const base = new URL(process.env.CTF_INTEGRATION_DATABASE_URL ?? "http://missing");
assert.equal(process.env.NODE_ENV, "test", "Use npm run test:integration");
assert.equal(base.hostname, "127.0.0.1");
assert.match(base.pathname, /^\/ctf_integration_[a-f0-9]{32}$/);
const adminUrl = new URL(base);
adminUrl.pathname = "/postgres";

await test("worker slots", { timeout: 60_000 }, async (t) => {
  const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
  const name = `ctf_integration_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE "${name}"`);
  const url = new URL(base);
  url.pathname = `/${name}`;
  const pool = new Pool({
    connectionString: url.toString(),
    max: 10,
    options: "-c search_path=ctf,public",
  });
  (globalThis as typeof globalThis & { ctfPool?: Pool }).ctfPool = pool;
  t.after(async () => {
    await closePool(pool);
    await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  });
  await migrateFreshDatabase(pool);
  const migration = await readFile(
    new URL("../../db/migrations/038-worker-slots.sql", import.meta.url),
    "utf8",
  );
  await pool.query(migration);
  const { acquireSlot, releaseSlot } = await import("../../lib/worker-slots");
  const held = async () =>
    (
      await pool.query("SELECT slot FROM ctf.worker_slots WHERE lease_until>now() ORDER BY slot")
    ).rows.map((row) => row.slot);
  t.beforeEach(() => pool.query("UPDATE ctf.worker_slots SET lease_until='-infinity', token=NULL"));

  await t.test("the migration seeds four slots and is rerunnable", async () => {
    await pool.query(migration);
    const { rows } = await pool.query("SELECT slot FROM ctf.worker_slots ORDER BY slot");
    assert.deepEqual(
      rows.map((row) => row.slot),
      [1, 2, 3, 4],
    );
  });

  await t.test("W3: five concurrent drains on four free slots admit exactly four", async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => acquireSlot()));
    const slots = results.filter((slot) => slot !== null);
    assert.equal(slots.length, 4);
    assert.deepEqual(slots.map((slot) => slot.slot).sort(), [1, 2, 3, 4]);
    assert.deepEqual(await held(), [1, 2, 3, 4]);
    assert.equal(await acquireSlot(), null, "a sixth finds none");
  });

  await t.test("W3: a released slot is taken again, lowest first", async () => {
    const taken = [await acquireSlot(), await acquireSlot(), await acquireSlot()];
    await releaseSlot(taken[1]!);
    assert.equal((await acquireSlot())?.slot, 2);
    assert.equal((await acquireSlot())?.slot, 4);
  });

  await t.test("W4: an expired lease is taken, and a stale token frees nothing", async () => {
    const first = (await acquireSlot())!;
    await pool.query("UPDATE ctf.worker_slots SET lease_until=now()-interval '1 second'");
    const second = (await acquireSlot())!;
    assert.equal(second.slot, 1, "the expired slot is reused");
    assert.notEqual(second.token, first.token);
    await releaseSlot(first);
    assert.deepEqual(await held(), [1], "the stale release left the new holder's lease");
    await releaseSlot(second);
    assert.deepEqual(await held(), []);
  });
});
