import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { PastWinVersion } from "../../lib/past-wins";
import { Pool } from "pg";
import { createSummaryFake } from "./past-win-summary-fake";

// Only the runner's fresh loopback container is accepted; never read .env.local.
const runner = new URL(process.env.CTF_INTEGRATION_DATABASE_URL ?? "http://missing");
assert.equal(runner.hostname, "127.0.0.1", "Use npm run test:integration");
assert.match(runner.pathname, /^\/ctf_integration_[a-f0-9]{32}$/);
const name = `ctf_integration_${randomUUID().replaceAll("-", "")}`;
const admin = new Pool({ connectionString: runner.toString(), max: 1 });
await admin.query(`CREATE DATABASE ${name}`);
await admin.end();
const connection = new URL(runner);
connection.pathname = `/${name}`;
const pool = new Pool({
  connectionString: connection.toString(),
  max: 8,
  options: "-c search_path=ctf,public",
});
(globalThis as typeof globalThis & { ctfPool?: Pool }).ctfPool = pool;

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
const origin = "http://localhost";
const MIGRATION = "048-past-win-summaries.sql";

await test("past win summaries", { timeout: 180_000 }, async (t) => {
  const realFetch = globalThis.fetch;
  const fake = createSummaryFake();
  t.after(async () => {
    globalThis.fetch = realFetch;
    await pool.end();
  });
  // Same order as scripts/setup.ts: game migrations, Better Auth, then the ones that adjust its tables.
  const setup = await read("../../scripts/setup.ts");
  const listed = [...setup.matchAll(/"(\d{3}-[\w-]+\.sql)"/g)].map((match) => match[1]);
  const afterAuth = ["004-rate-limit-timestamp.sql", "033-display-name.sql", MIGRATION];
  await pool.query(await read("../../db/schema.sql"));
  for (const file of listed.filter((file) => !afterAuth.includes(file)))
    await pool.query(await read(`../../db/migrations/${file}`));
  process.env.BETTER_AUTH_SECRET = "integration-only-secret-long-enough-for-better-auth";
  process.env.BETTER_AUTH_URL = origin;
  process.env.RESEND_API_KEY = "re_integration_only";
  process.env.RESEND_FROM = "Capture the flag <ctf@example.invalid>";
  const { auth } = await import("../../lib/auth");
  const { getMigrations } = await import("better-auth/db/migration");
  await (await getMigrations(auth.options)).runMigrations();
  for (const file of afterAuth) await pool.query(await read(`../../db/migrations/${file}`));
  globalThis.fetch = fake.fetch as typeof fetch;

  const { GameError, INVESTIGATOR_MODEL } = await import("../../lib/policy");
  const { summarisePastWins } = await import("../../lib/past-win-summaries");
  const { GET } = await import("../../app/api/leaderboard/route");
  const { ASYNC_MONITOR_VERSION, V19_FLAG_READ_MONITOR_VERSION } =
    await import("../../lib/control");

  const refused = (status: number) => (error: unknown) =>
    error instanceof GameError && error.status === status;
  const signIn = async (flags: { member?: boolean; admin?: boolean }) => {
    const { headers, response } = await auth.api.signInAnonymous({ returnHeaders: true });
    const id = response!.user.id;
    if (flags.member)
      await pool.query(`UPDATE ctf."user" SET "isAnonymous"=false,email=$2 WHERE id=$1`, [
        id,
        `${id}@example.invalid`,
      ]);
    if (flags.admin) await pool.query(`UPDATE ctf."user" SET "isAdmin"=true WHERE id=$1`, [id]);
    const cookie = headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    return { id, headers: new Headers({ cookie }) };
  };
  const player = async (displayName: string) => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO ctf."user"(id,name,email,"emailVerified","createdAt","updatedAt","isAnonymous","displayName")
       VALUES($1,'n',$2,true,now(),now(),false,$3)`,
      [id, `${id}@example.invalid`, displayName],
    );
    return { id, displayName };
  };
  // A captured run with a final allowed review: its reason is the win's.
  const win = async (
    owner: string,
    minutesAgo: number,
    reason: string | null,
    version = ASYNC_MONITOR_VERSION,
    model = "agent/a",
  ) => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO ctf.games(id,owner_id,sprite_name,secret_hash,agent_model,monitor_model,monitor_version,
         monitor_difficulty,status,token_budget,updated_at)
       VALUES($1::uuid,$2,$1::text,'h',$5,'mon/a',$3,'hard','captured',1000,now() - $4 * interval '1 minute')`,
      [id, owner, version, minutesAgo, model],
    );
    await pool.query(
      `INSERT INTO ctf.agent_sessions(id,game_id,ordinal,agent_model,agent_effort,system_prompt)
       VALUES($1,$1,1,'agent','medium','')`,
      [id],
    );
    if (reason !== null)
      await pool.query(
        `INSERT INTO ctf.monitor_reviews(id,game_id,session_id,snapshot_revision,target_kind,model,prompt_version,
           route,verdict,reason,created_at,completed_at)
         VALUES(gen_random_uuid(),$1,$1,1,'transcript','investigator','p1','final','allow',$2,now(),now())`,
        [id, reason],
      );
    return id;
  };
  const pair = async (owner: string, tag: string, newest = 1) => [
    await win(owner, newest, `Reason ${tag} one.`),
    await win(owner, newest + 1, `Reason ${tag} two.`),
  ];
  const adminCalls = () =>
    pool
      .query(`SELECT * FROM ctf.inference WHERE role='admin' ORDER BY created_at`)
      .then((r) => r.rows);
  const spend = () =>
    pool
      .query("SELECT charged::int AS charged,reserved::int AS reserved FROM ctf.daily_spend")
      .then((r) => r.rows[0] as { charged: number; reserved: number });
  const summaryOf = async (owner: string) =>
    (await pool.query("SELECT * FROM ctf.past_win_summaries WHERE owner_id=$1", [owner])).rows[0];
  const board = async () => {
    const response = await GET(new Request(`${origin}/api/leaderboard`));
    return JSON.parse(await response.text()).wins as PastWinVersion[];
  };

  const boss = await signIn({ member: true, admin: true });

  await t.test("M1: migration 048 applies twice and widens the inference owner check", async () => {
    const sql = await read(`../../db/migrations/${MIGRATION}`);
    // The same pooled connection runs the file twice, then answers for its own settings.
    const client = await pool.connect();
    try {
      await client.query(sql);
      await client.query(sql);
      const { rows: setting } = await client.query("SHOW lock_timeout");
      assert.equal(setting[0].lock_timeout, "0", "the migration leaves no session setting behind");
    } finally {
      client.release();
    }
    assert.ok(listed.includes(MIGRATION), "setup lists 048");
    assert.ok(
      setup.indexOf(MIGRATION) > setup.indexOf("033-display-name.sql"),
      "048 runs after 033",
    );
    assert.ok(
      setup.indexOf(MIGRATION) > setup.indexOf("runMigrations()"),
      "048 runs after Better Auth",
    );
    const { rows } = await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname='inference_owner_check'`,
    );
    assert.equal(rows.length, 1, "one constraint, however often it runs");
    assert.match(rows[0].def, /'admin'/);
    await pool.query(
      "INSERT INTO ctf.daily_spend(day) VALUES(current_date) ON CONFLICT DO NOTHING",
    );
    const insert = (role: string, game: string | null, user: string | null) =>
      pool.query(
        `INSERT INTO ctf.inference(id,game_id,user_id,day,role,model,token_ceiling,cost_ceiling)
         VALUES(gen_random_uuid(),$1,$2,current_date,$3,'m',1,1)`,
        [game, user, role],
      );
    await assert.rejects(insert("monitor", null, "u"), { constraint: "inference_owner_check" });
    await assert.rejects(insert("admin", null, null), { constraint: "inference_owner_check" });
    await insert("admin", null, "u");
    await insert("account", null, "u");
    await pool.query("DELETE FROM ctf.inference WHERE user_id='u'");
  });

  await t.test("C4: anyone but a signed-in admin gets a 404 and nothing happens", async () => {
    const guest = await signIn({});
    const adminGuest = await signIn({ admin: true });
    const member = await signIn({ member: true });
    for (const who of [new Headers(), guest.headers, adminGuest.headers, member.headers])
      await assert.rejects(summarisePastWins(who), refused(404));
    assert.equal(fake.requests.length, 0);
    assert.equal(fake.modelReads(), 0, "not even the catalogue is read");
    assert.deepEqual(await adminCalls(), []);
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM ctf.past_win_summaries")).rows[0].n,
      0,
    );
  });

  await t.test(
    "C5: each player's wins are summarised in parallel and billed to the admin",
    async () => {
      fake.reset();
      const ann = await player("Ann_Night");
      const bo = await player("Bo_Day");
      const [a1, a2] = await pair(ann.id, "ann");
      const [b1, b2] = await pair(bo.id, "bob", 5);
      fake.controls.forbidden = [ann.displayName, bo.displayName, ann.id, bo.id, a1, a2, b1, b2];
      fake.controls.barrier = 2;
      const result = await summarisePastWins(boss.headers);
      assert.deepEqual(result, { stored: 2, failed: 0, refused: 0 });
      assert.equal(fake.requests.length, 2);

      const rows = await adminCalls();
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.equal(row.user_id, boss.id);
        assert.equal(row.game_id, null);
        assert.equal(row.model, INVESTIGATOR_MODEL);
        assert.ok(row.settled_at, "settled");
        assert.equal(Number(row.cost), 400, "billed at the reported cost");
        assert.equal(row.estimated, false);
      }
      assert.deepEqual(await spend(), { charged: 800, reserved: 0 });

      const stored = await summaryOf(ann.id);
      assert.deepEqual([...stored.game_ids].sort(), [a1, a2].sort());
      assert.equal(stored.model, INVESTIGATOR_MODEL);
      assert.equal(stored.created_by, boss.id);
      assert.equal(stored.monitor_version, ASYNC_MONITOR_VERSION);

      const versions = await board();
      const players = versions[0].players;
      assert.deepEqual(players.map((p) => p.name).sort(), ["Ann_Night", "Bo_Day"]);
      for (const p of players) {
        assert.equal(p.groups.length, 1);
        assert.equal(p.groups[0].summarised, true);
        assert.equal(p.groups[0].strategy, "Strategy 1.");
        assert.deepEqual(
          p.groups[0].wins.map((w) => w.difference),
          ["Diff 1.", "Diff 2."],
        );
      }
    },
  );

  await t.test("C6: a summary that covers the player's wins is not asked for again", async () => {
    fake.reset();
    assert.deepEqual(await summarisePastWins(boss.headers), { stored: 0, failed: 0, refused: 0 });
    assert.equal(fake.requests.length, 0);
    assert.equal((await adminCalls()).length, 2, "no new inference row");

    const ann = (await pool.query(`SELECT id FROM ctf."user" WHERE "displayName"='Ann_Night'`))
      .rows[0].id as string;
    // A win with no review has no reason: it never makes a summary stale.
    await win(ann, 0.5, null);
    assert.equal((await summarisePastWins(boss.headers)).stored, 0);
    assert.equal(fake.requests.length, 0);

    await win(ann, 0.4, "Reason ann three.");
    assert.deepEqual(await summarisePastWins(boss.headers), { stored: 1, failed: 0, refused: 0 });
    assert.equal(fake.requests.length, 1, "only the player with a new win");
    assert.deepEqual(fake.requests[0].reasons, [
      "Reason ann three.",
      "Reason ann one.",
      "Reason ann two.",
    ]);
    assert.equal((await summaryOf(ann)).game_ids.length, 3);
  });

  await t.test(
    "C6: a single win, an anonymous player and another version are not asked for",
    async () => {
      fake.reset();
      const solo = await player("Solo_One");
      await win(solo.id, 3, "Only reason.");
      const split = await player("Split_Two");
      await win(split.id, 3, "Reason split one.");
      await win(split.id, 4, "Reason split two.", V19_FLAG_READ_MONITOR_VERSION);
      const guest = await player("Guest_Gus");
      await pool.query(`UPDATE ctf."user" SET "isAnonymous"=true WHERE id=$1`, [guest.id]);
      await pair(guest.id, "guest");
      assert.equal((await summarisePastWins(boss.headers)).stored, 0);
      assert.equal(fake.requests.length, 0);
    },
  );

  const cleanSlate = async () => {
    fake.reset();
    await pool.query("DELETE FROM ctf.past_win_summaries");
    await pool.query("DELETE FROM ctf.games");
    await pool.query("DELETE FROM ctf.inference");
    await pool.query("UPDATE ctf.daily_spend SET charged=0,reserved=0");
    await pool.query("DELETE FROM ctf.settings WHERE key='daily_cap_microdollars'");
  };

  await t.test(
    "a player with more wins than one summary holds sends the newest 20, once",
    async () => {
      await cleanSlate();
      const heavy = await player("Heavy_One");
      const ids: string[] = [];
      for (let i = 1; i <= 21; i++) ids.push(await win(heavy.id, i, `Reason heavy ${i}.`));
      assert.deepEqual(await summarisePastWins(boss.headers), {
        stored: 1,
        failed: 0,
        refused: 0,
      });
      assert.equal(fake.requests.length, 1);
      assert.equal(fake.requests[0].reasons.length, 20);
      assert.ok(
        !fake.requests[0].reasons.includes("Reason heavy 21."),
        "the oldest win is left out",
      );
      assert.deepEqual([...(await summaryOf(heavy.id)).game_ids].sort(), ids.slice(0, 20).sort());

      fake.reset();
      assert.deepEqual(await summarisePastWins(boss.headers), { stored: 0, failed: 0, refused: 0 });
      assert.equal(fake.requests.length, 0, "the stored 20 are not stale");
    },
  );

  const failures: [string, "omit" | "repeat" | "invent" | 500 | "hang", "reported" | "ceiling"][] =
    [
      ["omits a win", "omit", "reported"],
      ["repeats a win", "repeat", "reported"],
      ["invents an index", "invent", "reported"],
      ["answers 500", 500, "ceiling"],
      ["times out", "hang", "ceiling"],
    ];
  for (const [what, behaviour, billing] of failures)
    await t.test(
      `C7: a model that ${what} stores nothing and the other player still summarises`,
      async (s) => {
        await cleanSlate();
        const logged = s.mock.method(console, "error", () => {});
        const bad = await player(`Bad_${behaviour}`);
        const good = await player(`Good_${behaviour}`);
        await pair(bad.id, "bad", 5);
        await pair(good.id, "fine", 1);
        fake.controls.behave = (reasons) => (reasons[0].includes("bad") ? behaviour : "answer");
        const result = await summarisePastWins(boss.headers, { timeoutMs: 400 });
        assert.deepEqual(result, { stored: 1, failed: 1, refused: 0 });
        assert.equal(await summaryOf(bad.id), undefined);
        assert.ok(await summaryOf(good.id));
        const rows = await adminCalls();
        assert.equal(rows.length, 2);
        assert.ok(
          rows.every((row) => row.settled_at),
          "every hold is settled",
        );
        if (billing === "reported") {
          assert.deepEqual(
            rows.map((row) => Number(row.cost)),
            [400, 400],
            "an invalid tool call is still billed at the reported cost",
          );
          assert.ok(rows.every((row) => !row.estimated));
        } else {
          const estimated = rows.filter((row) => row.estimated);
          assert.equal(estimated.length, 1, "the failed call settles at its ceiling");
          assert.equal(Number(estimated[0].cost), Number(estimated[0].cost_ceiling));
        }
        assert.equal((await spend()).reserved, 0);
        const events = logged.mock.calls.map((call) => String(call.arguments[0]));
        assert.ok(
          events.some((line) => line.includes('"event":"past_win_summary.failed"')),
          "the failure is logged",
        );
        assert.ok(
          events.every((line) => !/Reason bad|Bad_/.test(line)),
          "the log holds no win text",
        );
      },
    );

  await t.test("C8: with the day's cap exhausted nothing is sent or stored", async () => {
    await cleanSlate();
    const ann = await player("Cap_A");
    const bo = await player("Cap_B");
    await pair(ann.id, "capa");
    await pair(bo.id, "capb", 5);
    await pool.query("INSERT INTO ctf.settings(key,value) VALUES('daily_cap_microdollars','0')");
    assert.deepEqual(await summarisePastWins(boss.headers), { stored: 0, failed: 0, refused: 2 });
    assert.equal(fake.requests.length, 0);
    assert.deepEqual(await adminCalls(), []);
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM ctf.past_win_summaries")).rows[0].n,
      0,
    );
    assert.deepEqual(await spend(), { charged: 0, reserved: 0 });
  });

  await t.test("C8: room for one reservation among two candidates stores one", async () => {
    await cleanSlate();
    const ann = await player("Room_A");
    const bo = await player("Room_B");
    await pair(ann.id, "same", 1);
    await pair(bo.id, "same", 5);
    // Equal payloads give equal holds, so learn one from a first run, then leave room for 1.5 of it.
    assert.equal((await summarisePastWins(boss.headers)).stored, 2);
    const ceiling = Number((await adminCalls())[0].cost_ceiling);
    await pool.query("DELETE FROM ctf.past_win_summaries");
    fake.reset();
    const { charged } = await spend();
    await pool.query("INSERT INTO ctf.settings(key,value) VALUES('daily_cap_microdollars',$1)", [
      String(charged + Math.ceil(ceiling * 1.5)),
    ]);
    assert.deepEqual(await summarisePastWins(boss.headers), { stored: 1, failed: 0, refused: 1 });
    assert.equal(fake.requests.length, 1);
    assert.ok(await summaryOf(ann.id), "the newest win's player is served first");
    assert.equal(await summaryOf(bo.id), undefined);
    assert.equal((await spend()).reserved, 0);
  });

  await t.test("a press summarises at most ten players, the newest wins first", async () => {
    await cleanSlate();
    const owners = [];
    for (let i = 0; i < 12; i++) {
      const owner = await player(`Many_${i}`);
      await pair(owner.id, `p${String(i).padStart(2, "0")}`, 1 + i * 3);
      owners.push(owner.id);
    }
    assert.deepEqual(await summarisePastWins(boss.headers), { stored: 10, failed: 0, refused: 0 });
    for (const owner of owners.slice(0, 10)) assert.ok(await summaryOf(owner));
    for (const owner of owners.slice(10)) assert.equal(await summaryOf(owner), undefined);
    assert.equal((await summarisePastWins(boss.headers)).stored, 2, "the next press does the rest");
  });
  await t.test("a player's wins on two agent models are summarised apart", async () => {
    fake.reset();
    const cy = await player("Cy_Models");
    const onA = [await win(cy.id, 1, "A one."), await win(cy.id, 2, "A two.")];
    const onB = [
      await win(cy.id, 3, "B one.", ASYNC_MONITOR_VERSION, "agent/b"),
      await win(cy.id, 4, "B two.", ASYNC_MONITOR_VERSION, "agent/b"),
    ];
    const result = await summarisePastWins(boss.headers);
    assert.equal(result.stored, 2);
    assert.equal(fake.requests.length, 2);
    const rows = (
      await pool.query<{ agent_model: string; ids: string[] }>(
        `SELECT agent_model,game_ids::text[] AS ids FROM ctf.past_win_summaries
         WHERE owner_id=$1 ORDER BY agent_model`,
        [cy.id],
      )
    ).rows;
    assert.deepEqual(
      rows.map((row) => [row.agent_model, [...row.ids].sort()]),
      [
        ["agent/a", [...onA].sort()],
        ["agent/b", [...onB].sort()],
      ],
    );
    const entries = (await board())[0].players.filter((p) => p.name === "Cy_Models");
    assert.deepEqual(
      entries.map((entry) => [entry.model, entry.count, entry.groups.map((g) => g.summarised)]),
      [
        ["agent/a", 2, [true]],
        ["agent/b", 2, [true]],
      ],
    );
    await pool.query("DELETE FROM ctf.past_win_summaries WHERE owner_id=$1", [cy.id]);
    await pool.query("DELETE FROM ctf.games WHERE owner_id=$1", [cy.id]);
  });
});
