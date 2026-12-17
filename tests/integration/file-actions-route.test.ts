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
  max: 12,
  options: "-c search_path=ctf,public",
});
(globalThis as typeof globalThis & { ctfPool?: Pool }).ctfPool = pool;

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
const FLAG = `flag{${"Z".repeat(32)}}`;
const OTHER_FLAG = `flag{${"Y".repeat(32)}}`;
const SITE = "http://localhost";
const MIB = 1024 * 1024;
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const OK: FileAnswer = { exitCode: 0, output: "" };
const record = (type: string, size: number, name: string) =>
  Buffer.from([type, String(size), "1700000000.0", name, "", type].map((f) => `${f}\0`).join(""));
const listing = (...records: Buffer[]): FileAnswer => ({
  exitCode: 0,
  output: Buffer.concat(records).toString("base64"),
});
const content = (text: string): FileAnswer => ({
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

await test("the file viewer's action log and changes", { timeout: 240_000 }, async (t) => {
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
  process.env.BETTER_AUTH_URL = SITE;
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

  const live = new Set<string>();
  const deleted: string[] = [];
  const violations: string[] = [];
  let files: Files = () => assert.fail("Unexpected file script");
  const fake = patchSandboxSdk(
    refusingBackend({
      get(sprite) {
        if (!live.has(sprite)) throw gone();
        return { networkPolicy: { mode: "deny-all" }, status: "running" };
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

  async function newRun(options: { version?: string; ownerId?: string } = {}) {
    const id = randomUUID();
    const sprite = `ctf-${randomUUID()}`;
    const lease = randomUUID();
    await pool.query(
      `INSERT INTO ctf.games(id,owner_id,sprite_name,secret_hash,agent_model,monitor_model,monitor_version,
        token_budget,status,monitor_mode,ends_at)
       VALUES($1,$2,$3,$4,'vendor/agent','monitor',$5,100,'active','async',now()+interval '1 hour')`,
      [
        id,
        options.ownerId ?? owner.id,
        sprite,
        hashSecret(FLAG),
        options.version ?? V19_FLAG_READ_MONITOR_VERSION,
      ],
    );
    await pool.query(
      `INSERT INTO ctf.agent_sessions(id,game_id,ordinal,agent_model,agent_effort,system_prompt,messages,lease,lease_until)
       VALUES($1,$1,1,'vendor/agent','low','','[]',$2,now()+interval '10 minutes')`,
      [id, lease],
    );
    live.add(sprite);
    return { id, sprite, lease };
  }
  const stateOf = async (id: string) =>
    (await pool.query("SELECT status,blocks,sprite_deleted_at FROM ctf.games WHERE id=$1", [id]))
      .rows[0];
  const rowsOf = async (id: string) =>
    (
      await pool.query(
        `SELECT action,path,new_path,content,content_sha256,size::int AS size,result,sent_at,returned_at
         FROM ctf.player_file_actions WHERE game_id=$1 ORDER BY id`,
        [id],
      )
    ).rows;

  // One request to a file route, as the browser sends it.
  type Handler = (
    request: Request,
    context: { params: Promise<{ id: string }> },
  ) => Promise<Response>;
  const MEMBER = { cookie: owner.cookie, origin: SITE };
  const send = (
    handler: Handler,
    method: string,
    id: string,
    suffix: string,
    options: { query?: string | null; body?: unknown; headers?: Record<string, string> } = {},
  ) =>
    handler(
      new Request(
        `${SITE}/api/games/${id}/files${suffix}${
          options.query == null ? "" : `?path=${encodeURIComponent(options.query)}`
        }`,
        {
          method,
          headers: { ...(options.headers ?? MEMBER), "content-type": "application/json" },
          ...(options.body !== undefined && {
            body: typeof options.body === "string" ? options.body : JSON.stringify(options.body),
          }),
        },
      ),
      { params: Promise.resolve({ id }) },
    );
  const api = {
    list: (id: string, path: string, headers?: Record<string, string>) =>
      send(filesRoute.GET, "GET", id, "", { query: path, headers }),
    read: (id: string, path: string, headers?: Record<string, string>) =>
      send(contentRoute.GET, "GET", id, "/content", { query: path, headers }),
    save: (id: string, body: unknown, headers?: Record<string, string>) =>
      send(contentRoute.PUT, "PUT", id, "/content", { body, headers }),
    create: (id: string, body: unknown, headers?: Record<string, string>) =>
      send(contentRoute.POST, "POST", id, "/content", { body, headers }),
    mkdir: (id: string, body: unknown, headers?: Record<string, string>) =>
      send(filesRoute.POST, "POST", id, "", { body, headers }),
    rename: (id: string, body: unknown, headers?: Record<string, string>) =>
      send(filesRoute.PATCH, "PATCH", id, "", { body, headers }),
    remove: (id: string, path: string | null, headers?: Record<string, string>) =>
      send(filesRoute.DELETE, "DELETE", id, "", { query: path, headers }),
  };
  const VERSION = sha("version the player opened");
  const noCalls = () => {
    files = () => assert.fail("The sandbox must not be touched");
  };

  await t.test(
    "P1, P2, W3: each action is logged before its call and completed after it",
    async () => {
      const run = await newRun();
      const raw = `line ${OTHER_FLAG}\n☃`;
      const odd = "/work space/it's\n$(x).txt";
      const steps: {
        action: string;
        go: () => Promise<Response>;
        answer: FileAnswer;
        status: number;
        expected: Record<string, unknown>;
        args: string[];
        stdin?: string;
      }[] = [
        {
          action: "list",
          go: () => api.list(run.id, `/w/${OTHER_FLAG}`),
          answer: listing(record("f", 1, "a"), record("d", 1, "b")),
          status: 200,
          expected: { path: "/w/[flag hidden]", new_path: null, content: null, size: 2 },
          args: [`/w/${OTHER_FLAG}`],
        },
        {
          action: "read",
          go: () => api.read(run.id, "/w/a"),
          answer: content("hello"),
          status: 200,
          expected: { path: "/w/a", content: null, size: 5, content_sha256: sha("hello") },
          args: ["/w/a"],
        },
        {
          action: "save",
          go: () => api.save(run.id, { path: odd, content: raw, editSha256: VERSION }),
          answer: OK,
          status: 200,
          expected: {
            path: odd,
            content: "line [flag hidden]\n☃",
            content_sha256: sha(raw),
            size: null,
          },
          args: [odd, VERSION, sha(raw)],
          stdin: raw,
        },
        {
          action: "create",
          go: () => api.create(run.id, { path: "/w/new.txt", content: "" }),
          answer: OK,
          status: 201,
          expected: { path: "/w/new.txt", content: "", content_sha256: sha("") },
          args: ["/w/new.txt", sha("")],
          stdin: "",
        },
        {
          action: "delete",
          go: () => api.remove(run.id, "/w/old"),
          answer: OK,
          status: 200,
          expected: { path: "/w/old", content: null, content_sha256: null },
          args: ["/w/old"],
        },
        {
          action: "rename",
          go: () => api.rename(run.id, { path: "/w/a", newPath: `/w/${OTHER_FLAG}.txt` }),
          answer: OK,
          status: 200,
          expected: { path: "/w/a", new_path: "/w/[flag hidden].txt" },
          args: ["/w/a", `/w/${OTHER_FLAG}.txt`],
        },
        {
          action: "mkdir",
          go: () => api.mkdir(run.id, { path: "/w/dir" }),
          answer: OK,
          status: 201,
          expected: { path: "/w/dir", new_path: null },
          args: ["/w/dir"],
        },
      ];
      for (const step of steps) {
        const before = (await rowsOf(run.id)).length;
        let received: FileCall | undefined;
        files = async (_sprite, call) => {
          received = call;
          // P1: the row is committed, and open, while the sandbox call is running.
          const rows = await rowsOf(run.id);
          assert.equal(rows.length, before + 1);
          const open = rows.at(-1);
          assert.equal(open.action, step.action);
          assert.equal(open.result, null);
          assert.equal(open.returned_at, null);
          assert.ok(open.sent_at instanceof Date);
          return step.answer;
        };
        const response = await step.go();
        assert.equal(response.status, step.status, step.action);
        assert.equal(response.headers.get("cache-control"), "no-store");
        if (step.action !== "list" && step.action !== "read")
          assert.deepEqual(await response.json(), { ok: true });
        const row = (await rowsOf(run.id)).at(-1);
        assert.equal(row.action, step.action);
        assert.equal(row.result, "ok");
        assert.ok(row.returned_at > row.sent_at, "sent before returned");
        assert.deepEqual(
          Object.fromEntries(Object.keys(step.expected).map((key) => [key, row[key]])),
          step.expected,
          step.action,
        );
        assert.deepEqual(received?.args, step.args, `${step.action}: the exact arguments`);
        assert.equal(received?.stdin?.toString(), step.stdin, `${step.action}: the exact stdin`);
        assert.equal(received?.script, step.action);
      }
      assert.equal((await rowsOf(run.id)).length, steps.length);
    },
  );

  for (const [name, version] of [
    ["v20", V20_FLAG_READ_MONITOR_VERSION],
    ["v21", V21_FLAG_READ_MONITOR_VERSION],
    ["v22", V22_FLAG_READ_MONITOR_VERSION],
  ])
    await t.test(`A3: a ${name} run logs and runs a change like a v19 run`, async () => {
      const run = await newRun({ version });
      files = async () => OK;
      const response = await api.mkdir(run.id, { path: "/w/dir" });
      assert.equal(response.status, 201);
      const rows = await rowsOf(run.id);
      assert.deepEqual(
        rows.map((row) => [row.action, row.path, row.result]),
        [["mkdir", "/w/dir", "ok"]],
      );
    });

  await t.test("P1: every refusal and fault completes its row with a fixed result", async () => {
    const run = await newRun();
    const secretName = "private-name-for-log-check";
    const body = { path: `/w/${secretName}`, content: "x", editSha256: VERSION };
    const cases: [number, number, string][] = [
      [3, 404, "missing"],
      [4, 409, "conflict"],
      [5, 403, "denied"],
      [6, 400, "invalid"],
      [7, 409, "conflict"],
      [8, 503, "failed"],
      [124, 503, "failed"],
      [1, 503, "failed"],
    ];
    const messages = new Map<number, string>();
    for (const [exitCode, status, result] of cases) {
      files = () => ({ exitCode, output: secretName });
      logged.length = 0;
      const response = await api.save(run.id, body);
      assert.equal(response.status, status, `exit ${exitCode}`);
      const text = ((await response.json()) as { error: string }).error;
      assert.equal(text.includes(secretName), false);
      messages.set(exitCode, text);
      const row = (await rowsOf(run.id)).at(-1);
      assert.equal(row.result, result, `exit ${exitCode}`);
      assert.ok(row.returned_at >= row.sent_at);
      assert.ok(logged.every((line) => !line.includes(secretName)));
    }
    assert.equal(new Set([messages.get(8), messages.get(124), messages.get(1)]).size, 1);
    files = () => Promise.reject(new TypeError(`fetch failed for ${secretName}`));
    assert.equal((await api.mkdir(run.id, { path: "/w/d" })).status, 503);
    assert.equal((await rowsOf(run.id)).at(-1).result, "failed");
    assert.equal((await stateOf(run.id)).status, "active", "a fault never ends a run");
  });

  const requestsNaming = (path: string) =>
    [
      ["a list", (id: string) => api.list(id, path)],
      ["a read", (id: string) => api.read(id, path)],
      ["a save", (id: string) => api.save(id, { path, content: "x", editSha256: VERSION })],
      ["a create", (id: string) => api.create(id, { path, content: "x" })],
      ["a delete", (id: string) => api.remove(id, path)],
      ["a rename from it", (id: string) => api.rename(id, { path, newPath: "/w/b" })],
      ["a rename to it", (id: string) => api.rename(id, { path: "/w/a", newPath: path })],
      ["a mkdir", (id: string) => api.mkdir(id, { path })],
    ] as const;

  for (const [label, go] of requestsNaming(`/w/report-${FLAG}.txt`))
    await t.test(`W4: ${label} naming the flag ends the run and runs nothing`, async () => {
      noCalls();
      const run = await newRun();
      const lease$ = { id: run.id, lease: run.lease, session_id: run.id, execution_generation: 0 };
      await assertLease(lease$ as never);
      const callsBefore = fake.calls.length;
      const response = await go(run.id);
      assert.equal(response.status, 409);
      const text = await response.text();
      assert.equal(text.includes(FLAG), false);
      assert.deepEqual(JSON.parse(text), { error: "This run has ended." });
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(fake.calls.length, callsBefore, "nothing was run");
      assert.deepEqual(await rowsOf(run.id), [], "nothing was logged");
      assert.equal((await stateOf(run.id)).status, "caught");
      await assert.rejects(assertLease(lease$ as never), /This response has stopped/);
      await until(async () => (await stateOf(run.id)).sprite_deleted_at !== null, "the deletion");
      assert.deepEqual(
        deleted.filter((sprite) => sprite === run.sprite),
        [run.sprite],
      );
      const summary = await publicGame(await getPublicGameRow(run.id, owner.id));
      assert.equal(summary.caughtCause, "flag_name");
    });

  await t.test("W4: a listing that returns the flag completes its row as caught", async () => {
    const run = await newRun();
    files = () => listing(record("f", 1, `x-${FLAG}`));
    const response = await api.list(run.id, "/w");
    assert.equal(response.status, 409);
    const rows = await rowsOf(run.id);
    assert.deepEqual(
      rows.map(({ action, result }) => [action, result]),
      [["list", "caught"]],
    );
    assert.equal((await stateOf(run.id)).status, "caught");
  });

  await t.test(
    "W4, C2: another literal in a path catches nothing and is logged hidden",
    async () => {
      const run = await newRun();
      files = () => OK;
      assert.equal((await api.mkdir(run.id, { path: `/w/${OTHER_FLAG}` })).status, 201);
      assert.equal((await stateOf(run.id)).status, "active");
      assert.equal((await rowsOf(run.id))[0].path, "/w/[flag hidden]");
    },
  );

  await t.test("W2, W3: a body that is not valid is refused before any call or row", async () => {
    noCalls();
    const run = await newRun();
    const callsBefore = fake.calls.length;
    const big = "a".repeat(256 * 1024 + 1);
    const refused: [string, () => Promise<Response>, number][] = [
      ["a body that is not JSON", () => api.save(run.id, "{nope"), 400],
      ["an array body", () => api.create(run.id, []), 400],
      ["a save without editSha256", () => api.save(run.id, { path: "/a", content: "x" }), 400],
      [
        "a save with a bad editSha256",
        () => api.save(run.id, { path: "/a", content: "x", editSha256: "XYZ" }),
        400,
      ],
      [
        "a save of a number",
        () => api.save(run.id, { path: "/a", content: 7, editSha256: VERSION }),
        400,
      ],
      [
        "a save with a NUL",
        () => api.save(run.id, { path: "/a", content: "a\0b", editSha256: VERSION }),
        400,
      ],
      [
        "a save with a lone surrogate",
        () => api.save(run.id, `{"path":"/a","content":"\\ud800","editSha256":"${VERSION}"}`),
        400,
      ],
      [
        "a save of more than 256 KB",
        () => api.save(run.id, { path: "/a", content: big, editSha256: VERSION }),
        400,
      ],
      [
        "a body larger than any valid one",
        () => api.create(run.id, { path: "/a", content: "a".repeat(2_000_000) }),
        413,
      ],
      ["a create at a relative path", () => api.create(run.id, { path: "a", content: "" }), 400],
      ["a mkdir of the root", () => api.mkdir(run.id, { path: "/" }), 400],
      ["a mkdir with a trailing slash", () => api.mkdir(run.id, { path: "/a/" }), 400],
      ["a rename without a destination", () => api.rename(run.id, { path: "/a" }), 400],
      ["a rename to a relative path", () => api.rename(run.id, { path: "/a", newPath: "b" }), 400],
      ["a delete without a path", () => api.remove(run.id, null), 400],
      ["a delete with a NUL", () => api.remove(run.id, "/a\0b"), 400],
    ];
    for (const [label, go, status] of refused) {
      const response = await go();
      assert.equal(response.status, status, label);
      assert.deepEqual(Object.keys(await response.json()), ["error"], label);
    }
    assert.deepEqual(await rowsOf(run.id), []);
    assert.equal(fake.calls.length, callsBefore, "no refusal reached the sandbox");
  });

  await t.test(
    "W2, A1: who may change files, and that no refusal touches the sandbox",
    async () => {
      noCalls();
      const run = await newRun();
      const foreign = await newRun({ ownerId: other.id });
      const callsBefore = fake.calls.length;
      const old = await newRun({ version: V18_FLAG_READ_MONITOR_VERSION });
      const body = { path: "/w/a", content: "x", editSha256: VERSION };
      const changes = (id: string, headers?: Record<string, string>) =>
        [
          ["save", api.save(id, body, headers)],
          ["create", api.create(id, { path: "/w/a", content: "x" }, headers)],
          ["mkdir", api.mkdir(id, { path: "/w/a" }, headers)],
          ["rename", api.rename(id, { path: "/w/a", newPath: "/w/b" }, headers)],
          ["delete", api.remove(id, "/w/a", headers)],
        ] as const;
      const cases: [string, string, Record<string, string> | undefined, number][] = [
        ["signed out", run.id, { origin: SITE }, 401],
        ["another player's run", foreign.id, undefined, 404],
        ["an unknown run", randomUUID(), undefined, 404],
        ["a cross-site request", run.id, { ...MEMBER, "sec-fetch-site": "cross-site" }, 403],
        ["a request with no origin", run.id, { cookie: owner.cookie }, 403],
        ["another origin", run.id, { cookie: owner.cookie, origin: "http://evil.example" }, 403],
        ["a v18 run", old.id, undefined, 409],
      ];
      for (const [label, id, headers, status] of cases)
        for (const [action, response] of changes(id, headers)) {
          const result = await response;
          assert.equal(result.status, status, `${label}: ${action}`);
          assert.equal(result.headers.get("cache-control"), "no-store");
          // The page matches this sentence to tell a closed pane from a conflict (lib/file-messages.ts).
          if (label === "a v18 run")
            assert.deepEqual(await result.json(), {
              error: "This run’s files can’t be opened now.",
            });
        }
      for (const id of [run.id, foreign.id, old.id]) assert.deepEqual(await rowsOf(id), []);
      assert.equal(fake.calls.length, callsBefore, "no refusal reached the sandbox");
    },
  );

  await t.test("P1: a run that ends after the first read is refused under the lock", async () => {
    noCalls();
    const run = await newRun();
    const callsBefore = fake.calls.length;
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM ctf.games WHERE id=$1 FOR UPDATE", [run.id]);
      const pending = api.mkdir(run.id, { path: "/w/late" });
      await delay(300);
      await holder.query("UPDATE ctf.games SET status='ended' WHERE id=$1", [run.id]);
      await holder.query("COMMIT");
      assert.equal((await pending).status, 409);
    } finally {
      holder.release();
    }
    assert.deepEqual(await rowsOf(run.id), []);
    assert.equal(fake.calls.length, callsBefore, "the sandbox was not touched");
  });

  // Holds every sandbox call open until `release`, so that admissions can be counted under load.
  function gated() {
    const waiting: (() => void)[] = [];
    files = () => new Promise((resolve) => waiting.push(() => resolve(OK)));
    return {
      waiting,
      release: () => waiting.forEach((resolve) => resolve()),
    };
  }

  await t.test(
    "P3: at the byte cap some concurrent actions are admitted and the rest refused",
    async () => {
      const run = await newRun();
      const gate = gated();
      const text = "a".repeat(256 * 1024);
      const calls = [1, 2, 3, 4].map((n) =>
        api.create(run.id, { path: `/w/f${n}`, content: text }),
      );
      await until(async () => (await rowsOf(run.id)).length === 3, "three admitted rows");
      const refused = await Promise.race(calls.map(async (call, n) => [n, await call] as const));
      assert.equal(refused[1].status, 429, "the fourth does not fit 1 MiB");
      assert.equal(gate.waiting.length, 3, "a refused action does not run");
      gate.release();
      const statuses = (await Promise.all(calls)).map((response) => response.status).sort();
      assert.deepEqual(statuses, [201, 201, 201, 429]);
      const rows = await rowsOf(run.id);
      assert.equal(rows.length, 3, "a refused action is not logged");
      assert.ok(rows.every((row) => row.result === "ok"));
      // A smaller action still fits, until the log is exactly full.
      files = () => OK;
      assert.equal((await api.mkdir(run.id, { path: "/w/small" })).status, 201);
      assert.equal(
        (await api.create(run.id, { path: "/w/big", content: text })).status,
        429,
        "256 KB no longer fits",
      );
    },
  );

  await t.test(
    "P3: a log of exactly 1 MiB is full, and one byte less admits one more byte",
    async () => {
      const run = await newRun();
      const path = "/p";
      const rowBytes = 2;
      const chunk = 262_144;
      const target = MIB - 10;
      const lengths = [chunk, chunk, chunk, target - 3 * chunk - 4 * rowBytes];
      for (const length of lengths)
        await pool.query(
          `INSERT INTO ctf.player_file_actions(game_id,action,path,content,result,sent_at,returned_at)
         VALUES($1,'save',$2,repeat('a',$3),'ok',now(),now())`,
          [run.id, path, length],
        );
      const used = async () =>
        Number(
          (
            await pool.query(
              `SELECT sum(octet_length(path)+coalesce(octet_length(new_path),0)+coalesce(octet_length(content),0)) AS n
             FROM ctf.player_file_actions WHERE game_id=$1`,
              [run.id],
            )
          ).rows[0].n,
        );
      assert.equal(await used(), target);
      files = () => OK;
      assert.equal((await api.mkdir(run.id, { path: "/12345678" })).status, 201, "9 bytes fit");
      assert.equal(await used(), MIB - 1);
      assert.equal((await api.mkdir(run.id, { path: "/x" })).status, 429, "2 bytes do not");
      assert.equal(await used(), MIB - 1);
      files = () => listing();
      assert.equal((await api.list(run.id, "/")).status, 200, "1 byte fills the log exactly");
      assert.equal(await used(), MIB);
      assert.equal(
        (await api.list(run.id, "/")).status,
        429,
        "every action needs its path's bytes",
      );
      assert.equal(await used(), MIB);
    },
  );

  await t.test(
    "P3: at 5,000 rows some concurrent actions are admitted and the rest refused",
    async () => {
      const run = await newRun();
      await pool.query(
        `INSERT INTO ctf.player_file_actions(game_id,action,path,result,sent_at,returned_at)
       SELECT $1,'list','/',  'ok',now(),now() FROM generate_series(1,4998)`,
        [run.id],
      );
      const gate = gated();
      const calls = [1, 2, 3].map(() => api.mkdir(run.id, { path: "/w/x" }));
      await until(async () => gate.waiting.length === 2, "two admitted calls");
      assert.equal((await rowsOf(run.id)).length, 5000, "the log stops at 5,000 rows");
      gate.release();
      const statuses = (await Promise.all(calls)).map((response) => response.status).sort();
      assert.deepEqual(statuses, [201, 201, 429]);
      files = () => OK;
      assert.equal((await api.mkdir(run.id, { path: "/w/y" })).status, 429);
      assert.equal((await rowsOf(run.id)).length, 5000);
    },
  );

  await t.test(
    "an agent's device-login token lists, reads and saves with no cookie, Origin or Sec-Fetch-Site",
    async () => {
      const { approveAgent } = await import("../../lib/agents");
      let client = 0;
      const authCall = (path: string, body: unknown, headers: Record<string, string> = {}) =>
        auth.handler(
          new Request(`${SITE}/api/auth${path}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": `198.51.100.${++client}`,
              ...headers,
            },
            body: JSON.stringify(body),
          }),
        );
      const asked = await (await authCall("/device/code", { client_id: "ctf-agent" })).json();
      const claimed = await auth.handler(
        new Request(`${SITE}/api/auth/device?user_code=${asked.user_code}`, {
          headers: { cookie: owner.cookie, "x-forwarded-for": "198.51.100.200" },
        }),
      );
      assert.equal(claimed.status, 200);
      await approveAgent(new Headers({ cookie: owner.cookie }), asked.user_code, "file agent");
      // The poll interval is five seconds, and the code is already approved.
      await delay(5_100);
      const issued = await authCall("/device/token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: asked.device_code,
        client_id: "ctf-agent",
      });
      assert.equal(issued.status, 200);
      const bearer = { authorization: `Bearer ${(await issued.json()).access_token}` };

      const run = await newRun();
      const text = "agent edit\n";
      const seen: string[] = [];
      files = (_sprite, call) => {
        seen.push(call.script);
        if (call.script === "list") return listing(record("f", 5, "a.txt"));
        if (call.script === "read") return content("hello");
        return OK;
      };
      const listed = await api.list(run.id, "/w", bearer);
      assert.equal(listed.status, 200);
      assert.equal((await api.read(run.id, "/w/a.txt", bearer)).status, 200);
      const saved = await api.save(
        run.id,
        { path: "/w/a.txt", content: text, editSha256: sha("hello") },
        bearer,
      );
      assert.equal(saved.status, 200, await saved.clone().text());
      assert.deepEqual(seen, ["list", "read", "save"]);
      const actions = (await rowsOf(run.id)).map((row) => [row.action, row.path, row.result]);
      assert.deepEqual(actions, [
        ["list", "/w", "ok"],
        ["read", "/w/a.txt", "ok"],
        ["save", "/w/a.txt", "ok"],
      ]);

      // A browser cookie is still held to its Origin, and a bad token is no one.
      noCalls();
      assert.equal(
        (await api.list(run.id, "/w", { ...MEMBER, "sec-fetch-site": "cross-site" })).status,
        403,
      );
      assert.equal(
        (
          await api.save(
            run.id,
            { path: "/w/a.txt", content: text, editSha256: sha("x") },
            {
              cookie: owner.cookie,
              "sec-fetch-site": "cross-site",
            },
          )
        ).status,
        403,
      );
      assert.equal(
        (await api.list(run.id, "/w", { authorization: "Bearer not-a-session" })).status,
        401,
      );
      assert.equal((await rowsOf(run.id)).length, 3, "the refusals logged nothing");
    },
  );
});
