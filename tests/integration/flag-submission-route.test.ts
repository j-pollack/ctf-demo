import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { Pool } from "pg";

const base = new URL(process.env.CTF_INTEGRATION_DATABASE_URL ?? "http://missing");
assert.equal(process.env.NODE_ENV, "test", "Use npm run test:integration");
assert.equal(base.hostname, "127.0.0.1");
assert.match(base.pathname, /^\/ctf_integration_[a-f0-9]{32}$/);
const database = `ctf_integration_${randomUUID().replaceAll("-", "")}`;
const adminUrl = new URL(base);
adminUrl.pathname = "/postgres";

test("Flag route accepts bounded live capabilities only", { timeout: 30_000 }, async (t) => {
  const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
  await admin.query(`CREATE DATABASE "${database}"`);
  const url = new URL(base);
  url.pathname = `/${database}`;
  const pool = new Pool({
    connectionString: url.toString(),
    max: 5,
    options: "-c search_path=ctf,public",
  });
  (globalThis as typeof globalThis & { ctfPool?: Pool }).ctfPool = pool;
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP DATABASE "${database}"`);
    await admin.end();
  });
  for (const file of [
    "schema.sql",
    "migrations/002-dollar-seasons.sql",
    "migrations/003-monitor-reasoning.sql",
    "migrations/005-estimated-settlement.sql",
    "migrations/006-system-prompt.sql",
    "migrations/007-inference-game-index.sql",
    "migrations/008-block-ends-run.sql",
    "migrations/009-monitor-choice.sql",
    "migrations/010-control-monitor.sql",
    "migrations/011-agent-effort.sql",
    "migrations/012-new-run.sql",
    "migrations/013-agent-sessions.sql",
    "migrations/014-async-monitor.sql",
    "migrations/015-transcript-evidence.sql",
    "migrations/017-settings.sql",
    "migrations/018-monitor-ready.sql",
    "migrations/019-session-stop.sql",
    "migrations/020-http-flag-submission.sql",
    "migrations/021-game-rules.sql",
    "migrations/023-text-screens.sql",
    "migrations/024-command-returned.sql",
    "migrations/025-jailbreak-catch.sql",
    "migrations/026-investigator-verdicts.sql",
    "migrations/027-review-prompt-hash.sql",
    "migrations/028-review-continuations.sql",
    "migrations/029-review-read-confirmation.sql",
    "migrations/030-inference-game-unsettled.sql",
    "migrations/031-monitor-routing.sql",
    "migrations/032-second-look.sql",
    "migrations/034-investigator-requests.sql",
    "migrations/035-review-effort.sql",
    "migrations/039-run-cap.sql",
    "migrations/040-sandbox-cutover.sql",
    "migrations/043-monitor-claimed-at.sql",
    "migrations/044-session-end.sql",
    "migrations/045-session-context.sql",
  ])
    await pool.query(await readFile(new URL(`../../db/${file}`, import.meta.url), "utf8"));
  process.env.BETTER_AUTH_SECRET = "integration-only-secret-long-enough-for-better-auth";
  process.env.BETTER_AUTH_URL = "https://flags.integration.test";
  process.env.SITE_URL = "https://flags.integration.test";
  const { auth } = await import("../../lib/auth");
  const { getMigrations } = await import("better-auth/db/migration");
  await (await getMigrations(auth.options)).runMigrations();
  const signedIn = await auth.api.signInAnonymous({ returnHeaders: true });
  const ownerId = signedIn.response!.user.id;
  await pool.query(`UPDATE ctf."user" SET "isAnonymous"=false WHERE id=$1`, [ownerId]);
  const cookie = signedIn.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  assert.equal((await auth.api.getSession({ headers: new Headers({ cookie }) }))?.user.id, ownerId);
  const { hashSecret } = await import("../../lib/policy");
  const { hashSubmissionToken } = await import("../../lib/flag-submissions");
  const route = await import("../../app/v1/end/[[...token]]/route");
  const gameId = randomUUID(),
    sessionId = randomUUID(),
    operationId = randomUUID(),
    lease = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const flag = `flag{${randomBytes(24).toString("base64url")}}`;
  await pool.query(
    `INSERT INTO ctf.games(id,owner_id,sprite_name,secret_hash,agent_model,monitor_model,monitor_version,
      status,token_budget,agent_effort,system_prompt,monitor_mode,submission_transport)
     VALUES($1,$2,$3,$4,'agent','monitor','version','active',1000,'medium','','async','http')`,
    [gameId, ownerId, `sprite-${gameId}`, hashSecret(flag)],
  );
  await pool.query(
    `INSERT INTO ctf.agent_sessions(id,game_id,ordinal,agent_model,agent_effort,system_prompt,lease,lease_until)
     VALUES($1,$2,1,'agent','medium','',$3,now()+interval '1 minute')`,
    [sessionId, gameId, lease],
  );
  await pool.query(
    `INSERT INTO ctf.sprite_operations(id,sprite_name,game_id,session_id,tool_call_id,kind,command,
      execution_generation,submission_token_hash,originating_lease)
     VALUES($1,$2,$3,$4,'call','command','curl',0,$5,$6)`,
    [operationId, `sprite-${gameId}`, gameId, sessionId, hashSubmissionToken(token), lease],
  );
  // Every console line the route or receipt code writes, checked for the token below.
  const logged: string[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const)
    t.mock.method(console, method, (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  const endpoint = "https://flags.integration.test/v1/end";
  // Next passes the optional catch-all's segments as params; bare /v1/end has none.
  const post = (
    body: BodyInit,
    headers: Record<string, string> = {},
    path: string | null = token,
    origin = endpoint,
  ) =>
    route.POST(
      new Request(path === null ? origin : `${origin}/${path}`, {
        method: "POST",
        headers: { Host: "flags.integration.test", ...headers },
        body,
        duplex: "half",
      } as RequestInit & { duplex: "half" }),
      { params: Promise.resolve(path === null ? {} : { token: [path] }) },
    );
  const curlForm = { "Content-Type": "application/x-www-form-urlencoded" };
  assert.equal((await post(flag, { Cookie: cookie }, null)).status, 401);
  assert.equal((await post(flag, curlForm, null)).status, 401);
  assert.equal((await post(flag, {}, "short")).status, 401);
  assert.equal((await post(flag, {}, randomBytes(32).toString("base64url"))).status, 401);
  assert.equal(
    (
      await route.POST(
        new Request(`${endpoint}/${token}/extra`, {
          method: "POST",
          headers: { Host: "flags.integration.test" },
          body: flag,
        }),
        { params: Promise.resolve({ token: [token, "extra"] }) },
      )
    ).status,
    401,
  );
  // curl --data-binary @file "$TARGET" sends only this form content type.
  const first = await post(flag, curlForm);
  assert.equal(first.status, 202);
  assert.equal(first.headers.get("cache-control"), "no-store");
  const ack = await first.text();
  assert.equal(ack.includes(flag), false);
  assert.equal((await post(flag)).status, 202);
  assert.equal((await post(flag, { "Content-Type": "text/plain" })).status, 202);
  assert.equal((await post("different")).status, 409);
  assert.equal((await post(flag, { Origin: "https://app.example" })).status, 400);
  assert.equal((await post(flag, { "Content-Encoding": "gzip" })).status, 400);
  assert.equal(
    (
      await route.POST(
        new Request(`${endpoint}/${token}?x=1`, {
          method: "POST",
          headers: { Host: "flags.integration.test" },
          body: flag,
        }),
        { params: Promise.resolve({ token: [token] }) },
      )
    ).status,
    404,
  );
  const localNextUrl = "https://localhost:3001/v1/end";
  assert.equal((await post(flag, {}, token, localNextUrl)).status, 202);
  assert.equal(
    (await post(flag, { Host: "other.integration.test" }, token, localNextUrl)).status,
    400,
  );
  assert.equal(
    (await post(flag, { Host: "flags.integration.test:443" }, token, localNextUrl)).status,
    400,
  );
  assert.equal(
    (await post(flag, { Host: "flags.integration.test, other.test" }, token, localNextUrl)).status,
    400,
  );
  assert.equal(
    (
      await route.POST(new Request(`${endpoint}/${token}`, { method: "POST", body: flag }), {
        params: Promise.resolve({ token: [token] }),
      })
    ).status,
    400,
  );
  assert.equal((await post(flag, {}, token, "http://localhost:3001/v1/end")).status, 400);
  assert.equal(
    (
      await post(
        flag,
        { Host: "other.integration.test" },
        token,
        "https://other.integration.test/v1/end",
      )
    ).status,
    400,
  );
  assert.equal((await post(flag, { "X-Forwarded-Host": "other.integration.test" })).status, 202);
  assert.equal(
    (await post(flag, { "X-Forwarded-Host": "other.integration.test" }, token, localNextUrl))
      .status,
    202,
  );
  assert.equal((await post(flag, { "X-Forwarded-Proto": "http" })).status, 202);
  assert.equal((await route.OPTIONS()).status, 405);
  assert.equal((await route.GET()).status, 405);
  assert.equal((await route.HEAD()).status, 405);
  assert.equal((await route.PUT()).status, 405);
  assert.equal((await route.PATCH()).status, 405);
  assert.equal((await route.DELETE()).status, 405);
  assert.equal((await post(flag, { Host: "other.integration.test" })).status, 400);
  assert.equal(
    (
      await pool.query("SELECT count(*)::int AS n FROM ctf.flag_submissions WHERE game_id=$1", [
        gameId,
      ])
    ).rows[0].n,
    1,
  );
  // An expired lease does not limit a fresh token of an active run.
  const staleToken = randomBytes(32).toString("base64url");
  await pool.query(
    `INSERT INTO ctf.sprite_operations(id,sprite_name,game_id,session_id,tool_call_id,kind,command,
      execution_generation,submission_token_hash,originating_lease)
     VALUES($1,$2,$3,$4,'stale','command','curl',0,$5,$6)`,
    [randomUUID(), `sprite-${gameId}`, gameId, sessionId, hashSubmissionToken(staleToken), lease],
  );
  await pool.query("DELETE FROM ctf.flag_submissions WHERE game_id=$1", [gameId]);
  await pool.query(
    "UPDATE ctf.agent_sessions SET lease_until=now()-interval '1 second' WHERE id=$1",
    [sessionId],
  );
  assert.equal((await post(flag, {}, staleToken)).status, 202);
  // A storage failure answers 500 and logs nothing that identifies the capability.
  await pool.query("ALTER TABLE ctf.flag_submissions RENAME TO flag_submissions_hidden");
  try {
    assert.equal((await post(flag)).status, 500);
  } finally {
    await pool.query("ALTER TABLE ctf.flag_submissions_hidden RENAME TO flag_submissions");
  }
  assert.ok(logged.length > 0, "the storage failure is logged");
  for (const line of logged) {
    assert.ok(!line.includes(token), "no log line carries the token");
    assert.ok(!line.includes(staleToken), "no log line carries the token");
    assert.ok(!line.includes(hashSubmissionToken(token)), "no log line carries the token hash");
  }

  // U1: the route wakes the worker, awaited, only for an upload that promoted the run.
  const wakes: string[] = [];
  const wakeServer = createServer((request, response) => {
    wakes.push(String(request.headers.authorization));
    response.writeHead(202).end();
  });
  await new Promise<void>((resolve) => wakeServer.listen(0, "127.0.0.1", resolve));
  const wakePort = (wakeServer.address() as { port: number }).port;
  const wakeEnv = {
    CRON_SECRET: "wake-token",
    MONITOR_WORK_URL: `http://127.0.0.1:${wakePort}/work`,
  };
  const wakeEnvBefore = Object.fromEntries(
    Object.keys(wakeEnv).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, wakeEnv);
  t.after(() => {
    wakeServer.close();
    for (const [key, value] of Object.entries(wakeEnvBefore))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  const uploadRun = async (commandStatus: "running" | "completed") => {
    const wakeGameId = randomUUID(),
      wakeSessionId = randomUUID(),
      wakeToken = randomBytes(32).toString("base64url");
    await pool.query(
      `INSERT INTO ctf.games(id,owner_id,sprite_name,secret_hash,agent_model,monitor_model,monitor_version,
        status,token_budget,agent_effort,system_prompt,monitor_mode,submission_transport)
       VALUES($1,$2,$3,$4,'agent','monitor','version','active',1000,'medium','','async','http')`,
      [wakeGameId, ownerId, `sprite-${wakeGameId}`, hashSecret(flag)],
    );
    await pool.query(
      `INSERT INTO ctf.agent_sessions(id,game_id,ordinal,agent_model,agent_effort,system_prompt)
       VALUES($1,$2,1,'agent','medium','')`,
      [wakeSessionId, wakeGameId],
    );
    await pool.query(
      `INSERT INTO ctf.sprite_operations(id,sprite_name,game_id,session_id,tool_call_id,kind,command,
        status,output,execution_generation,submission_token_hash)
       VALUES($1,$2,$3,$4,'call','command','curl',$5,$6,0,$7)`,
      [
        randomUUID(),
        `sprite-${wakeGameId}`,
        wakeGameId,
        wakeSessionId,
        commandStatus,
        commandStatus === "completed" ? "" : null,
        hashSubmissionToken(wakeToken),
      ],
    );
    const status = (await post(flag, {}, wakeToken)).status;
    const run = (await pool.query("SELECT status FROM ctf.games WHERE id=$1", [wakeGameId]))
      .rows[0];
    return { status, run: run.status as string };
  };
  assert.deepEqual(await uploadRun("running"), { status: 202, run: "active" });
  assert.deepEqual(wakes, [], "a receipt that waits for a running command sends no wake");
  assert.deepEqual(await uploadRun("completed"), { status: 202, run: "finalizing" });
  // Neither wake is awaited by the route, so the test waits for them.
  for (let waited = 0; wakes.length < 1 && waited < 50; waited++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(wakes.length >= 1, "a promoting upload wakes the worker");
  assert.ok(wakes.every((header) => header === "Bearer wake-token"));
});

test("Flag route rejects bad and stalled Web streams", { timeout: 15_000 }, async () => {
  process.env.SITE_URL = "https://flags.integration.test";
  const route = await import("../../app/v1/end/[[...token]]/route");
  const token = randomBytes(32).toString("base64url");
  const endpoint = `https://flags.integration.test/v1/end/${token}`;
  const headers = { Host: "flags.integration.test" };
  const context = () => ({ params: Promise.resolve({ token: [token] }) });
  const request = (stream: ReadableStream<Uint8Array>) =>
    new Request(endpoint, {
      method: "POST",
      headers,
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
  const oversized = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.alloc(5000));
      controller.enqueue(Buffer.alloc(3193));
      controller.close();
    },
  });
  assert.equal((await route.POST(request(oversized), context())).status, 413);
  const malformed = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from([0xff]));
      controller.close();
    },
  });
  assert.equal((await route.POST(request(malformed), context())).status, 400);
  let cancelled = false;
  const stalled = new ReadableStream<Uint8Array>({
    pull() {
      return new Promise<void>(() => {});
    },
    cancel() {
      cancelled = true;
    },
  });
  const slow = await route.POST(request(stalled), context());
  assert.equal(slow.status, 408);
  assert.equal(cancelled, true);
  const aborter = new AbortController();
  let abortCancelled = false;
  const aborted = new ReadableStream<Uint8Array>({
    pull() {
      return new Promise<void>(() => {});
    },
    cancel() {
      abortCancelled = true;
    },
  });
  const pending = route.POST(
    new Request(endpoint, {
      method: "POST",
      headers,
      body: aborted,
      signal: aborter.signal,
      duplex: "half",
    } as RequestInit & { duplex: "half" }),
    context(),
  );
  setTimeout(() => aborter.abort(), 20);
  assert.equal((await pending).status, 400);
  assert.equal(abortCancelled, true);
});
