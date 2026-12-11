import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import { createAccountFake } from "./display-name-fake";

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
const GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const cookieOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");

await test("an agent plays with a device-login token", { timeout: 120_000 }, async (t) => {
  t.after(() => pool.end());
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
  process.env.OPENROUTER_API_KEY = "sk-or-integration-only";
  const { auth } = await import("../../lib/auth");
  const { getMigrations } = await import("better-auth/db/migration");
  await (await getMigrations(auth.options)).runMigrations();
  for (const file of afterAuth) await pool.query(await read(`../../db/migrations/${file}`));

  const fake = createAccountFake();
  t.mock.method(globalThis, "fetch", fake.fetch);

  // Better Auth limits requests per client address, so each step has its own.
  let client = 0;
  const call = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
    auth.handler(
      new Request(`${origin}/api/auth${path}`, {
        ...init,
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": `198.51.100.${++client}`,
          ...init.headers,
        },
      }),
    );
  let mailed = 0;
  const signIn = async (email: string) => {
    const sent = await call("/sign-in/magic-link", {
      method: "POST",
      headers: { origin },
      body: JSON.stringify({ email, callbackURL: "/play" }),
    });
    assert.equal(sent.status, 200);
    const mail = await fake.waitForMail(++mailed);
    const verified = await auth.handler(new Request(mail.at(-1)!.link));
    assert.equal(verified.status, 302);
    return cookieOf(verified);
  };
  const requestCode = (clientId = "ctf-agent", extra: Record<string, unknown> = {}) =>
    call("/device/code", {
      method: "POST",
      body: JSON.stringify({ client_id: clientId, ...extra }),
    });
  const pollToken = (deviceCode: string) =>
    call("/device/token", {
      method: "POST",
      headers: { "user-agent": "agent-test/1.0" },
      body: JSON.stringify({
        grant_type: GRANT,
        device_code: deviceCode,
        client_id: "ctf-agent",
      }),
    });
  const { GET: games } = await import("../../app/api/games/route");
  const { POST: saveName } = await import("../../app/api/account/display-name/route");
  const readGames = (headers: Record<string, string>) =>
    games(new Request(`${origin}/api/games`, { headers }));
  const nameWith = (headers: Record<string, string>, displayName: string) =>
    saveName(
      new Request(`${origin}/api/account/display-name`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ displayName }),
      }),
    );

  const member = await signIn("member@example.invalid");
  const other = await signIn("other@example.invalid");
  const { approveAgent } = await import("../../lib/agents");
  let token = "";

  await t.test("A1: only the ctf-agent client can ask for a code", async () => {
    const refused = await requestCode("someone-else");
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).error, "invalid_client");
    const long = await requestCode("ctf-agent", { client_name: "x".repeat(201) });
    assert.equal(long.status, 400);
  });

  await t.test("A2: the member approves the code and the agent gets a token", async () => {
    const code = await requestCode("ctf-agent", { client_name: "  Claude\tCode  " });
    assert.equal(code.status, 200);
    const { device_code, user_code, verification_uri } = await code.json();
    assert.equal(new URL(verification_uri, origin).pathname, "/account/devices");

    const pending = await pollToken(device_code);
    assert.equal(pending.status, 400);
    assert.equal((await pending.json()).error, "authorization_pending");

    const claimed = await call(`/device?user_code=${user_code}`, {
      headers: { cookie: member },
    });
    assert.equal(claimed.status, 200);
    assert.equal((await claimed.json()).agent_name, "Claude Code", "the agent's proposed name");

    // Only the member who claimed the code can name and approve it.
    await assert.rejects(approveAgent(new Headers({ cookie: other }), user_code, "stolen"), {
      status: 403,
    });
    await approveAgent(new Headers({ cookie: member }), user_code, "  laptop\u202E agent ");

    // The poll interval is five seconds; a sooner poll is told to slow down.
    await new Promise((resolve) => setTimeout(resolve, 5_100));
    const issued = await pollToken(device_code);
    assert.equal(issued.status, 200);
    token = (await issued.json()).access_token;
    assert.ok(token);
    const named = await pool.query(`SELECT "agentName" FROM ctf."session" WHERE token=$1`, [token]);
    assert.equal(named.rows[0].agentName, "laptop agent", "the member's edit, cleaned");
  });

  await t.test("A3: the token plays without a cookie or an Origin header", async () => {
    const read = await readGames({ authorization: `Bearer ${token}` });
    assert.equal(read.status, 200);
    const named = await nameWith({ authorization: `Bearer ${token}` }, "agent_smith");
    assert.equal(named.status, 200, await named.clone().text());
    const stored = await pool.query(
      `SELECT "displayName" FROM ctf."user" WHERE email='member@example.invalid'`,
    );
    assert.equal(stored.rows[0].displayName, "agent_smith");
  });

  await t.test(
    "A4: a cookie request still needs its Origin, and a bad token is no one",
    async () => {
      assert.equal((await nameWith({ cookie: member }, "cookie_only")).status, 403);
      assert.equal((await readGames({ authorization: "Bearer not-a-session" })).status, 401);
      assert.equal(
        (await nameWith({ authorization: "Bearer not-a-session" }, "Nobody")).status,
        401,
      );
    },
  );

  await t.test("A5: the token is no login outside the game routes", async () => {
    const bearer = { authorization: `Bearer ${token}` };
    const email = await call("/change-email", {
      method: "POST",
      headers: bearer,
      body: JSON.stringify({ newEmail: "thief@example.invalid" }),
    });
    assert.equal(email.status, 401);
    const listed = await call("/list-sessions", { headers: bearer });
    assert.equal(listed.status, 401);

    const second = await (await requestCode()).json();
    await call(`/device?user_code=${second.user_code}`, {
      headers: bearer,
    });
    const row = await pool.query(`SELECT "userId" FROM ctf."deviceCode" WHERE "userCode"=$1`, [
      second.user_code,
    ]);
    assert.equal(row.rows[0].userId, null, "the token cannot claim another agent's code");

    // An admin's agent token is not an admin: admin checks read the cookie session only.
    await pool.query(`UPDATE ctf."user" SET "isAdmin"=true WHERE email='member@example.invalid'`);
    const { changeLimit } = await import("../../lib/limits-admin");
    await assert.rejects(changeLimit(new Headers(bearer), "runs_per_day", "7"), { status: 404 });
    await changeLimit(new Headers({ cookie: member }), "runs_per_day", "7");
    const saved = await pool.query(`SELECT value FROM ctf.settings WHERE key='runs_per_day'`);
    assert.equal(saved.rows[0].value, "7");
  });

  await t.test("A6: the member sees the agent and revokes it, and nothing else", async () => {
    const { connectedAgents, revokeAgent } = await import("../../lib/agents");
    const {
      rows: [owner],
    } = await pool.query(`SELECT id FROM ctf."user" WHERE email='member@example.invalid'`);
    const marks = await pool.query(
      `SELECT agent FROM ctf."session" WHERE "userId"=$1 ORDER BY agent`,
      [owner.id],
    );
    assert.deepEqual(
      marks.rows.map((row) => row.agent),
      [false, true],
      "the browser session is no agent; the device-login one is",
    );
    const listed = await connectedAgents(owner.id);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, "laptop agent");
    assert.equal(listed[0].userAgent, "agent-test/1.0");
    const browserId = (
      await pool.query(`SELECT id FROM ctf."session" WHERE "userId"=$1 AND NOT agent`, [owner.id])
    ).rows[0].id;
    const bearer = { authorization: `Bearer ${token}` };

    await revokeAgent(new Headers({ cookie: other }), listed[0].id);
    await assert.rejects(revokeAgent(new Headers(bearer), listed[0].id), { status: 401 });
    await revokeAgent(new Headers({ cookie: member }), browserId);
    assert.equal((await readGames(bearer)).status, 200, "another member and a token cannot revoke");
    assert.equal((await readGames({ cookie: member })).status, 200, "a browser is no agent");

    await revokeAgent(new Headers({ cookie: member }), listed[0].id);
    assert.equal((await readGames(bearer)).status, 401);
    assert.deepEqual(await connectedAgents(owner.id), []);
    assert.equal((await readGames({ cookie: member })).status, 200);
  });

  await t.test("A7: an expired token is refused", async () => {
    const { rows } = await pool.query(
      `SELECT id FROM ctf."user" WHERE email='member@example.invalid'`,
    );
    const { internalAdapter } = await auth.$context;
    const { token: stale } = await internalAdapter.createSession(rows[0].id);
    const headers = { authorization: `Bearer ${stale}` };
    assert.equal((await readGames(headers)).status, 200);
    await pool.query(
      `UPDATE ctf."session" SET "expiresAt"=now() - interval '1 second' WHERE token=$1`,
      [stale],
    );
    assert.equal((await readGames(headers)).status, 401);
  });

  await t.test("A8: a member can correct a mistyped code, within a limit", async () => {
    const check = (attempt: number) =>
      auth.handler(
        new Request(`${origin}/api/auth/device?user_code=WRONG${attempt}`, {
          headers: { cookie: member, "x-forwarded-for": "203.0.113.9" },
        }),
      );
    for (let attempt = 1; attempt <= 10; attempt++)
      assert.equal((await check(attempt)).status, 400, `attempt ${attempt} is checked`);
    assert.equal((await check(11)).status, 429);
  });
});
