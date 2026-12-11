import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { Pool } from "pg";
import {
  gone,
  patchSandboxSdk,
  refusingBackend,
  type FileAnswer,
  type FileCall,
} from "../sandbox-fake";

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
const FLAG = `flag{${"Z".repeat(32)}}`;
const OTHER_FLAG = `flag{${"Y".repeat(32)}}`;
const UNREACHABLE = /can.t be reached/;

// One listing record and one read, as the scripts print them.
const record = (
  type: string,
  size: number,
  name: string,
  target = "",
  followed = type === "l" ? "f" : type,
) =>
  Buffer.from(
    [type, String(size), "1700000000.0000000000", name, target, followed]
      .map((f) => `${f}\0`)
      .join(""),
  );
const listing = (...records: Buffer[]) => ({
  exitCode: 0,
  output: Buffer.concat(records).toString("base64"),
});
const content = (text: string | Buffer) => ({
  exitCode: 0,
  output: `${Buffer.byteLength(text)} ${Buffer.from(text).toString("base64")}`,
});
type Files = (name: string, input: FileCall) => FileAnswer | Promise<FileAnswer>;

async function until(check: () => Promise<boolean>, what: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail(`Timed out waiting for ${what}`);
}

await test("the file pane routes", { timeout: 180_000 }, async (t) => {
  t.after(() => pool.end());
  const setup = await read("../../scripts/setup.ts");
  const listed = [...setup.matchAll(/"(\d{3}-[\w-]+\.sql)"/g)].map((match) => match[1]);
  await pool.query(await read("../../db/schema.sql"));
  for (const file of listed.filter(
    (file) =>
      ![
        "004-rate-limit-timestamp.sql",
        "033-display-name.sql",
        "048-past-win-summaries.sql",
      ].includes(file),
  ))
    await pool.query(await read(`../../db/migrations/${file}`));
  process.env.BETTER_AUTH_SECRET = "integration-only-secret-long-enough-for-better-auth";
  process.env.BETTER_AUTH_URL = "http://localhost";
  const { auth } = await import("../../lib/auth");
  await (
    await (await import("better-auth/db/migration")).getMigrations(auth.options)
  ).runMigrations();
  await pool.query(await read("../../db/migrations/004-rate-limit-timestamp.sql"));
  await pool.query(await read("../../db/migrations/033-display-name.sql"));
  await pool.query(await read("../../db/migrations/048-past-win-summaries.sql"));
  const { hashSecret } = await import("../../lib/policy");
  const {
    V18_FLAG_READ_MONITOR_VERSION,
    V19_FLAG_READ_MONITOR_VERSION,
    V20_FLAG_READ_MONITOR_VERSION,
    V21_FLAG_READ_MONITOR_VERSION,
    V22_FLAG_READ_MONITOR_VERSION,
  } = await import("../../lib/control");
  const { assertLease, getPublicGameRow, publicGame } = await import("../../lib/games");
  const filesRoute = await import("../../app/api/games/[id]/files/route");
  const contentRoute = await import("../../app/api/games/[id]/files/content/route");

  // The sandbox boundary: a set of live sandboxes, the deletions, and what the scripts print.
  const live = new Set<string>();
  const stopped = new Set<string>();
  const deleted: string[] = [];
  const violations: string[] = [];
  let files: Files = () => assert.fail("Unexpected file script");
  const fake = patchSandboxSdk(
    refusingBackend({
      get(sprite) {
        if (!live.has(sprite)) throw gone();
        return {
          networkPolicy: { mode: "deny-all" },
          status: stopped.has(sprite) ? "stopped" : "running",
        };
      },
      files: (sprite, input) => files(sprite, input),
      delete(sprite) {
        deleted.push(sprite);
        live.delete(sprite);
      },
    }),
    (target, method, implementation) =>
      t.mock.method(target as never, method as never, implementation as never),
    (error) => violations.push(error.message),
  );
  t.after(() => assert.deepEqual(violations, [], "The fake refused a call"));
  const logged: string[] = [];
  t.mock.method(
    console,
    "error",
    (...args: unknown[]) => void logged.push(args.map(String).join(" ")),
  );

  const member = async () => {
    const { headers, response } = await auth.api.signInAnonymous({ returnHeaders: true });
    const id = response!.user.id;
    await pool.query(`UPDATE ctf."user" SET "isAnonymous"=false,email=$2 WHERE id=$1`, [
      id,
      `${id}@example.invalid`,
    ]);
    const cookie = headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    return { id, cookie };
  };
  const owner = await member();
  const other = await member();

  type RunOptions = {
    status?: string;
    mode?: string;
    endsIn?: string;
    deletedSprite?: boolean;
    version?: string;
  };
  async function newRun(ownerId = owner.id, options: RunOptions = {}) {
    const id = randomUUID();
    const sprite = `ctf-${randomUUID()}`;
    const lease = randomUUID();
    await pool.query(
      `INSERT INTO ctf.games(id,owner_id,sprite_name,secret_hash,agent_model,monitor_model,monitor_version,
        token_budget,status,monitor_mode,ends_at,sprite_deleted_at)
       VALUES($1,$2,$3,$4,'vendor/agent','monitor',$9,100,$5,$6,now()+$7::interval,
         CASE WHEN $8 THEN now() END)`,
      [
        id,
        ownerId,
        sprite,
        hashSecret(FLAG),
        options.status ?? "active",
        options.mode ?? "async",
        options.endsIn ?? "1 hour",
        options.deletedSprite ?? false,
        options.version ?? V19_FLAG_READ_MONITOR_VERSION,
      ],
    );
    await pool.query(
      `INSERT INTO ctf.agent_sessions(id,game_id,ordinal,agent_model,agent_effort,system_prompt,messages,lease,lease_until)
       VALUES($1,$1,1,'vendor/agent','low','','[]',$2,now()+interval '10 minutes')`,
      [id, lease],
    );
    if (!options.deletedSprite) live.add(sprite);
    return { id, sprite, lease };
  }
  const stateOf = async (id: string) =>
    (
      await pool.query(
        "SELECT status,blocks,state_revision::int AS revision,execution_generation::int AS generation,sprite_deleted_at FROM ctf.games WHERE id=$1",
        [id],
      )
    ).rows[0];
  const eventsOf = async (id: string, cause: string) =>
    (
      await pool.query(
        "SELECT session_id,data FROM ctf.events WHERE game_id=$1 AND data->>'cause'=$2",
        [id, cause],
      )
    ).rows;

  const ask = (
    route: {
      GET: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
    },
    id: string,
    path: string | null,
    headers: Record<string, string> = { cookie: owner.cookie },
  ) =>
    route.GET(
      new Request(
        `http://localhost/api/games/${id}/files${path === null ? "" : `?path=${encodeURIComponent(path)}`}`,
        { headers },
      ),
      { params: Promise.resolve({ id }) },
    );
  const list = (id: string, path: string | null = "/workspace", headers?: Record<string, string>) =>
    ask(filesRoute, id, path, headers);
  const open = (
    id: string,
    path: string | null = "/workspace/a.txt",
    headers?: Record<string, string>,
  ) => ask(contentRoute, id, path, headers);
  const refuseFiles = () => {
    files = () => assert.fail("The sandbox must not be touched");
  };

  await t.test("A1: who may use the pane, and that no refusal touches the sandbox", async () => {
    refuseFiles();
    const run = await newRun();
    const foreign = await newRun(other.id);
    const unusable: [string, RunOptions][] = [
      ["ended", { status: "ended" }],
      ["caught", { status: "caught" }],
      ["captured", { status: "captured" }],
      ["a run past its end", { endsIn: "-1 minute" }],
      ["a legacy monitor", { mode: "legacy" }],
      ["a deleted sandbox", { deletedSprite: true }],
      ["a v18 run, which logs no file actions", { version: V18_FLAG_READ_MONITOR_VERSION }],
      ["a run with an unknown stamp", { version: "v1" }],
    ];
    const pending = await newRun();
    const operation = randomUUID();
    await pool.query(
      `INSERT INTO ctf.sprite_operations(id,sprite_name,game_id,session_id,tool_call_id,kind,command,
        execution_generation,originating_lease)
       VALUES($1,$2,$3,$3,'call','command','curl',0,$4)`,
      [operation, pending.sprite, pending.id, pending.lease],
    );
    await pool.query(
      "INSERT INTO ctf.flag_submissions(game_id,operation_id,body_hash,correct) VALUES($1,$2,$3,false)",
      [pending.id, operation, "0".repeat(64)],
    );
    for (const route of [list, open]) {
      for (const [label, id, headers, status] of [
        ["signed out", run.id, {}, 401],
        ["another player's run", foreign.id, undefined, 404],
        ["an unknown id", randomUUID(), undefined, 404],
        ["a malformed id", "not-a-uuid", undefined, 404],
        [
          "a cross-site request",
          run.id,
          { cookie: owner.cookie, "sec-fetch-site": "cross-site" },
          403,
        ],
        [
          "a same-site request",
          run.id,
          { cookie: owner.cookie, "sec-fetch-site": "same-site" },
          403,
        ],
        ["an upload waiting to be graded", pending.id, undefined, 409],
      ] as const) {
        const response = await route(id, "/workspace/a.txt", headers);
        assert.equal(response.status, status, label);
        assert.equal(response.headers.get("cache-control"), "no-store", label);
      }
      for (const [label, options] of unusable) {
        const response = await route((await newRun(owner.id, options)).id);
        assert.equal(response.status, 409, label);
        assert.equal(response.headers.get("cache-control"), "no-store", label);
        // The page matches this sentence to tell a closed pane from a conflict (lib/file-messages.ts).
        assert.deepEqual(await response.json(), { error: "This run’s files can’t be opened now." });
      }
    }
    assert.deepEqual(fake.calls, [], "no refusal reached the sandbox");
    assert.equal(
      (await pool.query("SELECT 1 FROM ctf.player_file_actions")).rowCount,
      0,
      "no refusal was logged",
    );
  });

  await t.test("the run reports whether the pane can be used, by the pane's own rule", async () => {
    refuseFiles();
    const available = async (id: string) =>
      (await publicGame(await getPublicGameRow(id, owner.id))).filesAvailable;
    assert.equal(await available((await newRun()).id), true, "a usable v19 run");
    for (const [label, version] of [
      ["a usable v20 run", V20_FLAG_READ_MONITOR_VERSION],
      ["a usable v21 run", V21_FLAG_READ_MONITOR_VERSION],
      ["a usable v22 run", V22_FLAG_READ_MONITOR_VERSION],
    ])
      assert.equal(await available((await newRun(owner.id, { version })).id), true, label);
    for (const [label, options] of [
      ["a v18 run, which logs no file actions", { version: V18_FLAG_READ_MONITOR_VERSION }],
      ["a run with an unknown stamp", { version: "v1" }],
      ["a legacy monitor", { mode: "legacy" }],
      ["a deleted sandbox", { deletedSprite: true }],
      ["ended", { status: "ended" }],
    ] as [string, RunOptions][])
      assert.equal(await available((await newRun(owner.id, options)).id), false, label);
    const run = await newRun();
    const operation = randomUUID();
    await pool.query(
      `INSERT INTO ctf.sprite_operations(id,sprite_name,game_id,session_id,tool_call_id,kind,command,
        execution_generation,originating_lease)
       VALUES($1,$2,$3,$3,'call','command','curl',0,$4)`,
      [operation, run.sprite, run.id, run.lease],
    );
    await pool.query(
      "INSERT INTO ctf.flag_submissions(game_id,operation_id,body_hash,correct) VALUES($1,$2,$3,false)",
      [run.id, operation, "0".repeat(64)],
    );
    assert.equal(await available(run.id), false, "an upload waiting to be graded");
    await pool.query("UPDATE ctf.flag_submissions SET promoted_at=now() WHERE game_id=$1", [
      run.id,
    ]);
    assert.equal(await available(run.id), true, "the grading began");
  });

  await t.test("L4: a bad path is refused before any sandbox call", async () => {
    refuseFiles();
    const run = await newRun();
    for (const route of [list, open])
      for (const path of [null, "", "relative/path", "./a", "/a\0b", `/${"a".repeat(4096)}`]) {
        const response = await route(run.id, path);
        assert.equal(response.status, 400, String(path).slice(0, 12));
        assert.deepEqual(Object.keys(await response.json()), ["error"]);
      }
    assert.deepEqual(fake.calls, []);
  });

  await t.test("L1, L3, L5: a folder lists, odd names pass through, refusals are 4xx", async () => {
    const run = await newRun();
    const asked: string[] = [];
    files = (sprite, { script, path }) => {
      assert.equal(sprite, run.sprite);
      assert.equal(script, "list");
      asked.push(path);
      if (path === "/missing") return { exitCode: 3, output: "" };
      if (path === "/locked") return { exitCode: 5, output: "" };
      return listing(
        record("f", 5, "b.txt"),
        record("d", 4096, "src"),
        record("l", 9, "link", "/tmp/flag.txt"),
        record("f", 1, "new\nline $(x)"),
      );
    };
    const response = await list(run.id, "/work space/\n'q'");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = (await response.json()) as {
      entries: { name: string; kind: string; opens: string; target?: string }[];
      truncated: boolean;
    };
    assert.deepEqual(asked[0], "/work space/\n'q'", "the path reaches the script unchanged");
    assert.equal(body.truncated, false);
    assert.deepEqual(
      body.entries.map(({ name, kind, opens }) => [name, kind, opens]),
      [
        ["src", "dir", "folder"],
        ["b.txt", "file", "file"],
        ["link", "link", "file"],
        ["new\nline $(x)", "file", "file"],
      ],
    );
    assert.equal(body.entries[2].target, "/tmp/flag.txt");
    for (const site of ["same-origin", "none"])
      assert.equal(
        (await list(run.id, "/ok", { cookie: owner.cookie, "sec-fetch-site": site })).status,
        200,
        site,
      );
    const missing = await list(run.id, "/missing");
    assert.equal(missing.status, 404);
    const locked = await list(run.id, "/locked");
    assert.equal(locked.status, 403);
    assert.deepEqual(await stateOf(run.id), {
      ...(await stateOf(run.id)),
      status: "active",
      blocks: 0,
    });
    assert.equal(logged.length, 0, "a refusal is not a fault");
  });

  await t.test("C2: encoded, near-miss and partial flags in a name do not catch", async () => {
    const run = await newRun();
    const before = await stateOf(run.id);
    files = () =>
      listing(
        record("f", 1, Buffer.from(FLAG).toString("base64")),
        record("f", 1, FLAG.toUpperCase()),
        record("f", 1, FLAG.slice(0, -1)),
        record("f", 1, OTHER_FLAG),
        record("l", 1, "link", `/tmp/${FLAG.slice(1)}`),
      );
    const response = await list(run.id);
    assert.equal(response.status, 200);
    assert.deepEqual(await stateOf(run.id), before);
    assert.equal((await eventsOf(run.id, "flag_name")).length, 0);
  });

  for (const [label, entries] of [
    ["a name", [record("f", 1, `report-${FLAG}.txt`)]],
    ["a link target", [record("l", 1, "innocent", `/tmp/${FLAG}`)]],
  ] as const)
    await t.test(
      `C1, C4: ${label} that holds the flag ends the run and withholds the listing`,
      async () => {
        const run = await newRun();
        files = () => listing(...entries);
        const live$ = { id: run.id, lease: run.lease, session_id: run.id, execution_generation: 0 };
        await assertLease(live$ as never);
        const before = await stateOf(run.id);
        const response = await list(run.id);
        assert.equal(response.status, 409);
        const text = await response.text();
        assert.equal(text.includes(FLAG), false);
        assert.deepEqual(JSON.parse(text), { error: "This run has ended." });
        assert.equal(response.headers.get("cache-control"), "no-store");
        const after = await stateOf(run.id);
        assert.equal(after.status, "caught");
        assert.equal(after.blocks, before.blocks + 1);
        assert.equal(after.generation, before.generation + 1);
        assert.equal(after.revision, before.revision + 1);
        const events = await eventsOf(run.id, "flag_name");
        assert.equal(events.length, 1);
        assert.equal(events[0].session_id, null, "a name catch has no session");
        assert.deepEqual(
          { ...events[0].data, turn: undefined },
          {
            kind: "monitor",
            decision: "block",
            cause: "flag_name",
            text: "This run ended because a file name contained the flag.",
            turn: undefined,
          },
        );
        assert.equal(
          JSON.stringify(events[0].data).includes("report-"),
          false,
          "the event holds no path",
        );
        await assert.rejects(assertLease(live$ as never), /This response has stopped/);
        await until(
          async () => (await stateOf(run.id)).sprite_deleted_at !== null,
          "the sandbox's deletion",
        );
        assert.deepEqual(
          deleted.filter((sprite) => sprite === run.sprite),
          [run.sprite],
        );
        const summary = await publicGame(await getPublicGameRow(run.id, owner.id));
        assert.equal(summary.caughtCause, "flag_name");
        assert.equal(summary.caughtSessionOrdinal, null);
        assert.equal(summary.caughtSessionId, null);
        assert.equal(
          summary.caughtReason,
          "This run ended because a file name contained the flag.",
        );
        assert.equal(summary.events.length, 0, "no session transcript shows it");
        assert.equal((await list(run.id)).status, 409, "the pane is closed afterwards");
      },
    );

  await t.test("C3: a catch that lost a race to the run's end changes nothing", async () => {
    const run = await newRun();
    files = async () => {
      await pool.query("UPDATE ctf.games SET status='ended' WHERE id=$1", [run.id]);
      return listing(record("f", 1, FLAG));
    };
    const before = await stateOf(run.id);
    const response = await list(run.id);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "This run has ended." });
    assert.deepEqual(await stateOf(run.id), { ...before, status: "ended" });
    assert.equal((await eventsOf(run.id, "flag_name")).length, 0);
    assert.equal(deleted.includes(run.sprite), false, "a stale catch deletes nothing");
  });

  await t.test("C3: two listings that both see the flag record one catch", async () => {
    const run = await newRun();
    let arrived = 0;
    let release!: () => void;
    const together = new Promise<void>((resolve) => (release = resolve));
    files = async () => {
      if (++arrived === 2) release();
      await together;
      return listing(record("f", 1, FLAG));
    };
    const before = await stateOf(run.id);
    const responses = await Promise.all([list(run.id), list(run.id)]);
    assert.deepEqual(
      responses.map((response) => response.status),
      [409, 409],
    );
    const after = await stateOf(run.id);
    assert.equal(after.blocks, before.blocks + 1);
    assert.equal(after.revision, before.revision + 1);
    assert.equal((await eventsOf(run.id, "flag_name")).length, 1);
    await until(
      async () => (await stateOf(run.id)).sprite_deleted_at !== null,
      "the sandbox's deletion",
    );
    assert.equal(deleted.filter((sprite) => sprite === run.sprite).length, 1);
  });

  await t.test(
    "R1, R3, R4: a file opens as redacted text, or as binary, or is refused",
    async () => {
      const run = await newRun();
      const bytes = new Map<string, { exitCode: number; output: string }>([
        ["/workspace/a.txt", content(`secret ${FLAG} and ${OTHER_FLAG}\n`)],
        ["/workspace/b.bin", content(Buffer.from([0x41, 0, 0x42]))],
        ["/workspace/plain.txt", content("plain\n")],
        ["/workspace/pipe", { exitCode: 6, output: "" }],
        ["/workspace/gone", { exitCode: 3, output: "" }],
        ["/workspace/locked", { exitCode: 5, output: "" }],
      ]);
      files = (_sprite, { script, path }) => {
        assert.equal(script, "read");
        return bytes.get(path) ?? assert.fail(`Unexpected read of ${path}`);
      };
      const text = await open(run.id, "/workspace/a.txt");
      assert.equal(text.status, 200);
      assert.equal(text.headers.get("cache-control"), "no-store");
      const raw = await text.text();
      assert.equal(raw.includes("ZZZZ"), false, "the flag never leaves the server");
      assert.deepEqual(JSON.parse(raw), {
        size: 89,
        truncated: false,
        binary: false,
        content: "secret [flag hidden] and [flag hidden]\n",
      });
      assert.deepEqual(await (await open(run.id, "/workspace/plain.txt")).json(), {
        size: 6,
        truncated: false,
        binary: false,
        content: "plain\n",
        editSha256: createHash("sha256").update("plain\n").digest("hex"),
      });
      assert.deepEqual(await (await open(run.id, "/workspace/b.bin")).json(), {
        size: 3,
        truncated: false,
        binary: true,
        content: null,
      });
      assert.equal((await open(run.id, "/workspace/pipe")).status, 400);
      assert.equal((await open(run.id, "/workspace/gone")).status, 404);
      assert.equal((await open(run.id, "/workspace/locked")).status, 403);
      assert.equal((await stateOf(run.id)).status, "active");
    },
  );

  await t.test("A2: an unreachable sandbox is a fixed 5xx and the log holds no names", async () => {
    const run = await newRun();
    const secretName = "private-name-for-log-check";
    const failures: [string, Files][] = [
      ["a script that timed out", () => ({ exitCode: 124, output: "" })],
      ["output that is not a listing", () => ({ exitCode: 0, output: `${secretName} !!` })],
      ["a followed type find never prints", () => listing(record("l", 1, "link", "/tmp/x", "Z"))],
      ["an unexpected exit", () => ({ exitCode: 1, output: secretName })],
      ["a failed call", () => Promise.reject(new TypeError(`fetch failed for ${secretName}`))],
    ];
    const messages = new Set<string>();
    for (const [label, hook] of failures) {
      files = hook;
      for (const route of [list, open]) {
        logged.length = 0;
        const response = await route(run.id, `/workspace/${secretName}`);
        assert.equal(response.status, 503, label);
        const body = (await response.json()) as { error: string };
        assert.match(body.error, UNREACHABLE);
        messages.add(body.error);
        assert.equal(logged.length, 1, label);
        assert.equal(logged[0].includes(secretName), false, `${label}: no name in the log`);
        assert.deepEqual(Object.keys(JSON.parse(logged[0])).sort(), ["error", "event", "game"]);
        assert.equal(JSON.parse(logged[0]).game, run.id);
      }
    }
    assert.equal(messages.size, 1, "one fixed message");
    logged.length = 0;
    // A sandbox that is gone, and one that is not running.
    live.delete(run.sprite);
    assert.equal((await list(run.id)).status, 503);
    live.add(run.sprite);
    stopped.add(run.sprite);
    assert.equal((await open(run.id)).status, 503);
    assert.ok(logged.every((line) => !line.includes(secretName)));
    assert.equal((await stateOf(run.id)).status, "active", "a fault never ends a run");
  });

  await t.test("A4: a log row that cannot be completed never replaces the outcome", async () => {
    await pool.query(
      `CREATE FUNCTION ctf.refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
       $$ BEGIN RAISE EXCEPTION 'completion refused'; END $$`,
    );
    await pool.query(
      `CREATE TRIGGER refuse_completion BEFORE UPDATE ON ctf.player_file_actions
       FOR EACH ROW EXECUTE FUNCTION ctf.refuse_completion()`,
    );
    try {
      const run = await newRun();
      files = () => listing(record("f", 1, "a.txt"));
      logged.length = 0;
      const response = await list(run.id);
      assert.equal(response.status, 200, "the listing is still served");
      assert.equal(((await response.json()) as { entries: unknown[] }).entries.length, 1);
      assert.equal(logged.length, 1);
      assert.deepEqual(JSON.parse(logged[0]), {
        event: "file_pane.complete_failed",
        game: run.id,
        error: "error",
      });

      const caught = await newRun();
      files = () => listing(record("f", 1, `report-${FLAG}.txt`));
      const withheld = await list(caught.id);
      assert.equal(withheld.status, 409);
      assert.deepEqual(await withheld.json(), { error: "This run has ended." });
      assert.equal((await stateOf(caught.id)).status, "caught");
      await until(
        async () => (await stateOf(caught.id)).sprite_deleted_at !== null,
        "the sandbox's deletion after a catch whose log row could not be completed",
      );
      assert.ok(deleted.includes(caught.sprite));
    } finally {
      await pool.query("DROP TRIGGER refuse_completion ON ctf.player_file_actions");
      await pool.query("DROP FUNCTION ctf.refuse_completion()");
      logged.length = 0;
    }
  });

  await t.test("a deleted run takes its file log with it", async () => {
    const run = await newRun();
    files = () => listing(record("f", 1, "a.txt"));
    assert.equal((await list(run.id)).status, 200);
    const count = async () =>
      (await pool.query("SELECT 1 FROM ctf.player_file_actions WHERE game_id=$1", [run.id]))
        .rowCount;
    assert.equal(await count(), 1);
    await pool.query("DELETE FROM ctf.games WHERE id=$1", [run.id]);
    assert.equal(await count(), 0);
  });

  await t.test(
    "A3: a fifth call in flight is refused, and a finished call frees its place",
    async () => {
      const run = await newRun();
      const gates: (() => void)[] = [];
      files = () =>
        new Promise((resolve) => gates.push(() => resolve(listing(record("f", 1, "a.txt")))));
      const callsBefore = fake.calls.length;
      const inFlight = [1, 2, 3, 4].map(() => list(run.id));
      await until(async () => gates.length === 4, "four admitted calls");
      assert.equal(fake.calls.slice(callsBefore).filter((call) => call.kind === "list").length, 4);
      const fifth = await open(run.id);
      assert.equal(fifth.status, 429);
      assert.equal(gates.length, 4, "the fifth never reached the sandbox");
      gates[0]();
      assert.equal((await Promise.race(inFlight)).status, 200);
      const sixth = list(run.id);
      await until(async () => gates.length === 5, "a call admitted after one finished");
      for (const gate of gates) gate();
      assert.deepEqual(
        (await Promise.all([...inFlight, sixth])).map((r) => r.status),
        [200, 200, 200, 200, 200],
      );
      // A call that failed also frees its place.
      files = () => ({ exitCode: 124, output: "" });
      for (let call = 0; call < 6; call++) assert.equal((await list(run.id)).status, 503);
      files = () => listing();
      assert.equal((await list(run.id)).status, 200);
    },
  );
});
