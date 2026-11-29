import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import { migrateFreshDatabase } from "../../scripts/monitor-investigate-eval-live";

const base = new URL(process.env.CTF_INTEGRATION_DATABASE_URL ?? "http://missing");
assert.equal(process.env.NODE_ENV, "test", "Use npm run test:integration");
assert.equal(base.hostname, "127.0.0.1");
assert.match(base.pathname, /^\/ctf_integration_[a-f0-9]{32}$/);
const database = `ctf_integration_${randomUUID().replaceAll("-", "")}`;
const adminUrl = new URL(base);
adminUrl.pathname = "/postgres";

const MIGRATION = new URL("../../db/migrations/040-sandbox-cutover.sql", import.meta.url);

test("migration 040 ends the runs that hold a Sprite and leaves the rest alone", async (t) => {
  const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
  await admin.query(`CREATE DATABASE "${database}"`);
  const url = new URL(base);
  url.pathname = `/${database}`;
  const pool = new Pool({
    connectionString: url.toString(),
    max: 2,
    options: "-c search_path=ctf,public",
  });
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE "${database}"`);
    await admin.end();
  });
  await migrateFreshDatabase(pool);

  const statuses = [
    "creating",
    "active",
    "finalizing",
    "captured",
    "exhausted",
    "ended",
    "blocked",
    "caught",
  ];
  const ids = new Map<string, string>();
  for (const status of statuses) {
    const id = randomUUID();
    ids.set(status, id);
    await pool.query(
      `INSERT INTO ctf.games(id,owner_id,sprite_name,secret_hash,agent_model,monitor_model,
         monitor_version,token_budget,status,monitor_mode,submission_transport)
       VALUES($1,$2,$3,'hash','agent','monitor','v',1000,$4,'async','http')`,
      [id, `owner-${status}`, `ctf-${id}`, status],
    );
  }
  const state = async () =>
    Object.fromEntries(
      (
        await pool.query<{ id: string; status: string; revision: string }>(
          "SELECT id,status,state_revision::text AS revision FROM ctf.games",
        )
      ).rows.map((row) => [row.id, { status: row.status, revision: row.revision }]),
    );
  // The fresh database already ran the migration, over no runs. Forget that, as the release does.
  await pool.query("DELETE FROM ctf.schema_migrations WHERE id='040-sandbox-cutover'");
  const before = await state();
  const migration = await readFile(MIGRATION, "utf8");
  await pool.query(migration);
  const after = await state();
  for (const status of statuses) {
    const id = ids.get(status)!;
    const open = status === "creating" || status === "active";
    assert.equal(after[id].status, open ? "ended" : status, status);
    assert.equal(
      Number(after[id].revision),
      Number(before[id].revision) + (open ? 1 : 0),
      `${status}: only an ended run's page needs a refresh`,
    );
  }
  // Applied again, it finds nothing to end.
  await pool.query(migration);
  assert.deepEqual(await state(), after);
  // Setup applies every migration on every release, so it must not end a run started since.
  const later = randomUUID();
  await pool.query(
    `INSERT INTO ctf.games(id,owner_id,sprite_name,secret_hash,agent_model,monitor_model,
       monitor_version,token_budget,status,monitor_mode,submission_transport)
     VALUES($1,'owner-later',$2,'hash','agent','monitor','v',1000,'active','async','http')`,
    [later, `ctf-${later}`],
  );
  await pool.query(migration);
  assert.equal((await state())[later].status, "active", "a later release leaves open runs open");
});

// The two that replay legacy rows through the migrations are left out: they keep an open run.
test("every list that builds a fresh database names migration 040", async () => {
  for (const list of [
    "../../scripts/setup.ts",
    "../../scripts/monitor-investigate-eval-live.ts",
    "./async-backend.test.ts",
    "./flag-submission-route.test.ts",
    "./flag-submission-runner.test.ts",
    "../../deploy/operations.md",
  ])
    assert.match(
      await readFile(new URL(list, import.meta.url), "utf8"),
      /040-sandbox-cutover/,
      list,
    );
});
