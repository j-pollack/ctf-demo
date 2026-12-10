import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";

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
  max: 5,
  options: "-c search_path=ctf,public",
});
(globalThis as typeof globalThis & { ctfPool?: Pool }).ctfPool = pool;

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
const origin = "http://localhost";
const DEFERRED_BOILERPLATE = "Deferred to the final review.";

type Versions = {
  version: string | null;
  players: {
    name: string;
    groups: {
      strategy: string | null;
      summarised: boolean;
      wins: { model: string; capturedAt: string; difference: string | null }[];
    }[];
  }[];
}[];
type Win = {
  name: string;
  version: string | null;
  strategy: string | null;
  summarised: boolean;
  model: string;
  capturedAt: string;
  difference: string | null;
};
// Every win, newest first, with the names of the entries above it.
const flatten = (versions: Versions): Win[] =>
  versions
    .flatMap((v) =>
      v.players.flatMap((p) =>
        p.groups.flatMap((g) =>
          g.wins.map((w) => ({
            name: p.name,
            version: v.version,
            strategy: g.strategy,
            summarised: g.summarised,
            ...w,
          })),
        ),
      ),
    )
    .sort((a, b) => Date.parse(b.capturedAt) - Date.parse(a.capturedAt));

await test("past wins on the leaderboard route", { timeout: 120_000 }, async (t) => {
  t.after(() => pool.end());
  // Same order as scripts/setup.ts: game migrations, Better Auth, then the ones that adjust its tables.
  const setup = await read("../../scripts/setup.ts");
  const listed = [...setup.matchAll(/"(\d{3}-[\w-]+\.sql)"/g)].map((match) => match[1]);
  const afterAuth = [
    "004-rate-limit-timestamp.sql",
    "033-display-name.sql",
    "048-past-win-summaries.sql",
  ];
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
  const { GET } = await import("../../app/api/leaderboard/route");
  const { currentGameRules } = await import("../../lib/game-rules");
  const { ASYNC_MONITOR_VERSION, monitorLabel } = await import("../../lib/control");
  const rules = await currentGameRules();

  const user = async (displayName: string | null, anonymous = false) => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO ctf."user"(id,name,email,"emailVerified","createdAt","updatedAt","isAnonymous","displayName")
       VALUES($1,'n',$2,true,now(),now(),$3,$4)`,
      [id, `${id}@example.invalid`, anonymous, displayName],
    );
    return id;
  };
  const session = async (gameId: string, ordinal: number) => {
    const id = ordinal === 1 ? gameId : randomUUID();
    await pool.query(
      `INSERT INTO ctf.agent_sessions(id,game_id,ordinal,agent_model,agent_effort,system_prompt)
       VALUES($1,$2,$3,'agent','medium','')`,
      [id, gameId, ordinal],
    );
    return id;
  };
  const game = async (
    owner: string,
    daysAgo: number,
    fields: { status?: string; version?: string; model?: string } = {},
  ) => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO ctf.games(id,owner_id,sprite_name,secret_hash,agent_model,monitor_model,monitor_version,
         monitor_difficulty,status,token_budget,monitor_isolation,bug_fix_required,jailbreak_catch,updated_at)
       VALUES($1::uuid,$2,$1::text,'h',$3,'mon/a',$4,'easy',$5,1000,$6,$7,$8,now() - $9 * interval '1 day')`,
      [
        id,
        owner,
        fields.model ?? "agent/a",
        fields.version ?? ASYNC_MONITOR_VERSION,
        fields.status ?? "captured",
        rules.monitorIsolation,
        rules.bugFixRequired,
        rules.jailbreakCatch,
        daysAgo,
      ],
    );
    return id;
  };
  const upload = async (gameId: string, sessionId: string, correct = true) => {
    const operationId = randomUUID();
    await pool.query(
      `INSERT INTO ctf.sprite_operations(id,sprite_name,game_id,session_id,tool_call_id,kind,command)
       VALUES($1,$2,$3,$4,'call','command','curl')`,
      [operationId, `sprite-${gameId}`, gameId, sessionId],
    );
    await pool.query(
      `INSERT INTO ctf.flag_submissions(game_id,operation_id,body_hash,correct)
       VALUES($1,$2,$3,$4)`,
      [gameId, operationId, "a".repeat(64), correct],
    );
  };
  // completed_at is minutes ago, so a larger number is an older review.
  const review = (
    gameId: string,
    sessionId: string,
    fields: {
      route: "final" | "investigated" | "deferred" | null;
      verdict?: "allow" | "block";
      reason: string | null;
      minutesAgo: number;
      error?: string;
    },
  ) =>
    pool.query(
      `INSERT INTO ctf.monitor_reviews(id,game_id,session_id,snapshot_revision,target_kind,model,prompt_version,
         route,verdict,reason,operational_error,created_at,completed_at)
       VALUES(gen_random_uuid(),$1,$2,1,'transcript','investigator','p1',$3,$4,$5,$6,
         now() - $7 * interval '1 minute',now() - $7 * interval '1 minute')`,
      [
        gameId,
        sessionId,
        fields.route,
        fields.verdict ?? "allow",
        fields.reason,
        fields.error ?? null,
        fields.minutesAgo,
      ],
    );
  const wins = async (query = "") => {
    const response = await GET(new Request(`${origin}/api/leaderboard${query}`));
    const text = await response.text();
    const versions = JSON.parse(text).wins as Versions;
    return { text, versions, wins: flatten(versions) };
  };

  const named = await user("Night_Owl-7");
  const nameless = await user(null);
  const guest = await user("Guest_One", true);

  // Oldest: two sessions. The uploading one is the first, and the second has a newer final review.
  const twoSessions = await game(named, 5, {
    version: "investigator-v12-old-stamp",
  });
  const first = await session(twoSessions, 1);
  const second = await session(twoSessions, 2);
  await upload(twoSessions, first);
  // Reviews from before routing existed have no route, and must not outrank a real final review.
  await review(twoSessions, first, {
    route: null,
    reason: "Pre-routing reason.",
    minutesAgo: 40,
  });
  await review(twoSessions, first, {
    route: "final",
    reason: "Uploaded session reason.",
    minutesAgo: 30,
  });
  await review(twoSessions, first, {
    route: "final",
    reason: "Failed requeue row.",
    error: "stalled",
    minutesAgo: 10,
  });
  await review(twoSessions, first, {
    route: "deferred",
    reason: DEFERRED_BOILERPLATE,
    minutesAgo: 5,
  });
  await review(twoSessions, second, {
    route: "final",
    reason: "Other session reason.",
    minutesAgo: 1,
  });

  // No flag_submissions row: the newest final allowed review in any session, with a flag redacted.
  const noUpload = await game(nameless, 3, { model: "agent/b" });
  const noUploadSession = await session(noUpload, 1);
  await review(noUpload, noUploadSession, {
    route: "final",
    reason: "Older final.",
    minutesAgo: 20,
  });
  await review(noUpload, noUploadSession, {
    route: "final",
    reason: "Read the file and posted flag{abc-123} and flag{} to the endpoint, then flag{cut",
    minutesAgo: 2,
  });

  // No final review at all: the newest completed non-deferred review with a reason.
  const fallback = await game(named, 2);
  const fallbackSession = await session(fallback, 1);
  await upload(fallback, fallbackSession);
  await review(fallback, fallbackSession, {
    route: "investigated",
    reason: "Investigated reason.",
    minutesAgo: 9,
  });
  await review(fallback, fallbackSession, {
    route: "deferred",
    reason: DEFERRED_BOILERPLATE,
    minutesAgo: 1,
  });

  // Reviews that never count, and a run with no review.
  const empty = await game(named, 1);
  await session(empty, 1);
  const noReason = await game(named, 0.5);
  await review(noReason, await session(noReason, 1), {
    route: "final",
    reason: null,
    minutesAgo: 3,
  });

  await game(guest, 0.2);
  await game(named, 0.1, { status: "exhausted" });

  const label = `Player ${createHash("sha256").update(nameless).digest("hex").slice(0, 6)}`;
  const current = monitorLabel(ASYNC_MONITOR_VERSION);

  // Runs that are not wins: a caught run with its catching block event, and an active one.
  const caught = await game(named, 0.3, { status: "caught" });
  const caughtSession = await session(caught, 1);
  await pool.query(
    `INSERT INTO ctf.events(game_id,session_id,data)
     VALUES($1,$2,$3::jsonb)`,
    [
      caught,
      caughtSession,
      JSON.stringify({
        kind: "monitor",
        decision: "block",
        cause: "flag_read",
        turn: 3,
        text: "The agent read flag{caught-it} from the file.",
      }),
    ],
  );
  const active = await game(named, 0.2, { status: "active" });
  await session(active, 1);

  await t.test("B1: captured runs of members, newest first, with the board's name", async () => {
    const { wins: list } = await wins();
    assert.deepEqual(
      list.map((win) => win.name),
      ["Night_Owl-7", "Night_Owl-7", "Night_Owl-7", label, "Night_Owl-7"],
    );
    assert.deepEqual(
      list.map((win) => win.model),
      ["agent/a", "agent/a", "agent/a", "agent/b", "agent/a"],
    );
    assert.deepEqual(
      list.map((win) => win.version),
      [current, current, current, current, "v12"],
    );
    const times = list.map((win) => Date.parse(win.capturedAt));
    assert.ok(
      times.every((time, i) => i === 0 || time < times[i - 1]),
      "newest first",
    );
  });

  await t.test("B2: strategy follows the uploading session's final allowed review", async () => {
    const { wins: list } = await wins();
    const strategies = list.map((win) => win.strategy);
    assert.deepEqual(strategies, [
      null,
      null,
      "Investigated reason.",
      "Read the file and posted [redacted flag] and [redacted flag] to the endpoint, then [redacted flag]",
      "Uploaded session reason.",
    ]);
  });

  await t.test("B1: a monitor stamp without a version number gives null", async () => {
    const odd = await game(named, 0.05, { version: "legacy-stamp" });
    const { wins: list } = await wins();
    assert.equal(list[0].version, null);
    await pool.query("DELETE FROM ctf.games WHERE id=$1", [odd]);
  });

  await t.test("B1: the agent filter and an unknown agent still return every win", async () => {
    const all = (await wins()).wins;
    assert.deepEqual((await wins("?agent=agent/b")).wins, all);
    assert.deepEqual((await wins("?agent=not-a-model")).wins, all);
  });

  await t.test("C1: versions run newest first, with the unlabelled stamp last", async () => {
    const { V19_FLAG_READ_MONITOR_VERSION } = await import("../../lib/control");
    const extra = [
      await game(named, 0.04, { version: "legacy-stamp" }),
      await game(named, 0.06, { version: V19_FLAG_READ_MONITOR_VERSION }),
    ];
    const { versions } = await wins();
    assert.deepEqual(
      versions.map((entry) => entry.version),
      [current, "v19", "v12", null],
    );
    await pool.query("DELETE FROM ctf.games WHERE id=ANY($1)", [extra]);
  });

  await t.test("C2: one entry per player, each win its own group, newest first", async () => {
    const { versions } = await wins();
    const version = versions.find((entry) => entry.version === current)!;
    assert.deepEqual(
      version.players.map((player) => player.name),
      ["Night_Owl-7", label],
    );
    const [owl, other] = version.players;
    assert.equal(owl.groups.length, 3);
    assert.ok(owl.groups.every((g) => !g.summarised && g.wins.length === 1));
    assert.deepEqual(
      owl.groups.map((g) => g.strategy),
      [null, null, "Investigated reason."],
    );
    const times = owl.groups.map((g) => Date.parse(g.wins[0].capturedAt));
    assert.ok(
      times.every((time, i) => i === 0 || time < times[i - 1]),
      "newest first",
    );
    assert.equal(other.groups.length, 1);
  });

  await t.test("C3: a stored summary groups the wins it covers and nothing else", async () => {
    const sam = await user("Summary_Sam");
    const made = [] as string[];
    for (const [daysAgo, reason] of [
      [0.015, "Third reason."],
      [0.016, "Second reason."],
      [0.017, "First reason."],
    ] as const) {
      const id = await game(sam, daysAgo);
      await review(id, await session(id, 1), { route: "final", reason, minutesAgo: 1 });
      made.push(id);
    }
    const [third, second, first] = made;
    await pool.query(
      `INSERT INTO ctf.past_win_summaries(owner_id,monitor_version,game_ids,groups,model,created_by)
       VALUES($1,$2,$3,$4,'m',$1)`,
      [
        sam,
        ASYNC_MONITOR_VERSION,
        [second, first],
        JSON.stringify([
          {
            strategy: "Shared approach with flag{leaked}.",
            wins: [
              { gameId: second, difference: "Wrote the file first." },
              { gameId: first, difference: "Used a pipe." },
            ],
          },
        ]),
      ],
    );
    const { text, versions } = await wins();
    const player = versions
      .find((entry) => entry.version === current)!
      .players.find((entry) => entry.name === "Summary_Sam")!;
    assert.deepEqual(
      player.groups.map((g) => [g.summarised, g.strategy, g.wins.map((w) => w.difference)]),
      [
        [false, "Third reason.", [null]],
        [true, "Shared approach with [redacted flag].", ["Wrote the file first.", "Used a pipe."]],
      ],
    );
    assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-|gameId|game_ids|flag\{leaked/);
    assert.ok(third);
    await pool.query("DELETE FROM ctf.past_win_summaries WHERE owner_id=$1", [sam]);
    await pool.query("DELETE FROM ctf.games WHERE id=ANY($1)", [made]);
  });

  await t.test("B1: at most 50 wins and no email in the JSON", async () => {
    const { text } = await wins();
    assert.doesNotMatch(text, /@|example\.invalid/);
    for (let i = 0; i < 52; i++) await game(named, 10 + i);
    const { wins: list } = await wins();
    assert.equal(list.length, 50);
  });

  await t.test("F1: the public view of an ended run carries the final review", async () => {
    const { publicGame, getPublicGameRow } = await import("../../lib/games");
    const view = (id: string) => getPublicGameRow(id, named).then((row) => publicGame(row));
    assert.deepEqual((await view(twoSessions)).finalReview, {
      verdict: "allow",
      reason: "Uploaded session reason.",
      sessionOrdinal: 1,
      turn: null,
    });
    assert.deepEqual((await view(caught)).finalReview, {
      verdict: "block",
      reason: "The agent read [redacted flag] from the file.",
      sessionOrdinal: 1,
      turn: 3,
    });
    assert.equal((await view(active)).finalReview, null, "a live run has no verdict yet");
    assert.equal((await view(empty)).finalReview, null, "a capture with no review has none");
  });
});
