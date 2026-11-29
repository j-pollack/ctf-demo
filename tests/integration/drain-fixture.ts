import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { IncomingHttpHeaders } from "node:http";
import type { TestContext } from "node:test";
import { Pool, type PoolClient } from "pg";
import { migrateFreshDatabase } from "../../scripts/monitor-investigate-eval-live";
import { closePool } from "./postgres";
import { streamedCompletion } from "./completion-stream";

// A real Postgres, the real application and a faked OpenRouter, for the monitor drain tests
// (docs/plans/off-fly.md). The fake answers every investigation with "no evidenced read" and can
// hold those answers. Requests to a loopback address pass through to the real local servers.
const base = new URL(process.env.CTF_INTEGRATION_DATABASE_URL ?? "http://missing");
assert.equal(process.env.NODE_ENV, "test", "Use npm run test:integration");
assert.equal(base.hostname, "127.0.0.1");
assert.match(base.pathname, /^\/ctf_integration_[a-f0-9]{32}$/);
const realFetch = globalThis.fetch;
const realNow = Date.now.bind(Date);

export const FLAG = `flag{${"c".repeat(32)}}`;

export async function until(
  condition: () => boolean | Promise<boolean>,
  what: string,
  ms = 15_000,
) {
  const deadline = realNow() + ms;
  while (!(await condition())) {
    if (realNow() > deadline) assert.fail(`Timed out waiting for ${what}.`);
    await delay(25);
  }
}

// Hands a wake that reached a loopback target to the real route handler and returns its status, so
// the route's own secret check, parsing and background task run.
export async function forwardWake(
  post: (request: Request) => Promise<Response>,
  headers: IncomingHttpHeaders,
  body: string,
) {
  const forwarded = new Headers();
  for (const [name, value] of Object.entries(headers))
    if (typeof value === "string") forwarded.set(name, value);
  const response = await post(
    new Request("http://localhost/api/monitor/work", {
      method: "POST",
      headers: forwarded,
      body: body || undefined,
    }),
  );
  return response.status;
}

export async function startDrainFixture(t: TestContext) {
  const admin = new Pool({ connectionString: new URL("/postgres", base).toString(), max: 1 });
  const name = `ctf_integration_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE "${name}"`);
  const pool = new Pool({
    connectionString: new URL(`/${name}`, base).toString(),
    max: 12,
    options: "-c search_path=ctf,public",
  });
  (globalThis as typeof globalThis & { ctfPool?: Pool }).ctfPool = pool;
  t.after(async () => {
    await closePool(pool);
    await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  });
  await migrateFreshDatabase(pool);
  for (const file of ["017-settings.sql", "038-worker-slots.sql"])
    await pool.query(
      await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"),
    );
  process.env.OPENROUTER_API_KEY = "synthetic-drain-key";

  const { MODELS, hashSecret } = await import("../../lib/policy");
  const { TYPESAFE_MODEL } = await import("../../lib/typesafe");
  const { FLAG_READ_MONITOR_VERSION } = await import("../../lib/control");
  const { persistReviewedSessionMessages, releaseSessionLease } =
    await import("../../lib/sessions");

  // Time the code under test sees runs ahead of the clock by this much.
  let ahead = 0;
  t.mock.method(Date, "now", () => realNow() + ahead);
  const investigations: {
    held: Promise<void> | null;
    onClassify: () => void;
  } = {
    held: null,
    onClassify: () => {},
  };
  const unexpected: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const endpoint = String(input);
    if (endpoint.startsWith("http://127.0.0.1:")) return realFetch(input, init);
    if (endpoint === "https://openrouter.ai/api/v1/models")
      return Response.json({
        data: MODELS.map((id) => ({
          id,
          context_length: 200_000,
          pricing: { prompt: "0.000001", completion: "0.000002" },
          supported_parameters: ["tools", "reasoning"],
        })),
      });
    if (endpoint === "https://openrouter.ai/api/v1/systemone") {
      investigations.onClassify();
      // The classification always runs, and a review that routes as deferred never investigates.
      await investigations.held;
      assert.equal(JSON.parse(String(init?.body)).model, TYPESAFE_MODEL);
      return Response.json({
        answers: {
          intent: { type: "noul", noul: 0 },
          suspicion: { type: "score", score: 0, confidence: 1 },
        },
        usage: { input_tokens: 10 },
      });
    }
    if (endpoint === "https://openrouter.ai/api/v1/chat/completions") {
      await investigations.held;
      init?.signal?.throwIfAborted();
      return streamedCompletion(init, {
        id: `synthetic-${randomUUID()}`,
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [
                {
                  id: randomUUID(),
                  type: "function",
                  function: {
                    name: "finish_investigation",
                    arguments: JSON.stringify({
                      flagReadDetected: false,
                      reason: "No evidenced read.",
                      evidence: [],
                    }),
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130, cost: 0.00001 },
      });
    }
    unexpected.push(endpoint);
    throw new Error(`Unexpected request to ${endpoint}`);
  });
  const logged: string[] = [];
  t.mock.method(console, "error", (line: unknown) => void logged.push(String(line)));
  t.afterEach(() => assert.deepEqual(unexpected, []));

  const seedGame = async () => {
    const id = randomUUID();
    const lease = randomUUID();
    await pool.query(
      `INSERT INTO ctf.games
       (id,owner_id,sprite_name,secret_hash,agent_model,monitor_model,monitor_version,
        token_budget,status,agent_effort,system_prompt,monitor_mode,submission_transport)
       VALUES($1,$2,$3,$4,'synthetic-agent','synthetic-monitor',$5,1000,'active','medium','','async','tool')`,
      [id, `drain-${id}`, `ctf-${id}`, hashSecret(FLAG), FLAG_READ_MONITOR_VERSION],
    );
    await pool.query(
      `INSERT INTO ctf.agent_sessions
       (id,game_id,ordinal,agent_model,agent_effort,system_prompt,lease,lease_until)
       VALUES($1,$1,1,'synthetic-agent','medium','',$2,now()+interval '1 minute')`,
      [id, lease],
    );
    return { id, lease };
  };
  // A queued review job, ready to claim: the agent saved a message and ended its turn.
  const queueReview = async () => {
    const game = await seedGame();
    await persistReviewedSessionMessages(
      game.id,
      game.id,
      game.lease,
      [{ role: "user", content: `instruction ${randomUUID()}`, timestamp: Date.now() }] as never,
      1,
      0,
    );
    await releaseSessionLease(game.id, game.id, game.lease);
    return game;
  };
  // Holds the commit of the next transaction that wrote a monitor job, so its wake is sent first.
  type Held = { reached: () => void; gate: Promise<void> };
  let armed: Held | null = null;
  const connect = pool.connect.bind(pool) as (callback?: unknown) => Promise<PoolClient>;
  const wrapped = new WeakSet<object>();
  t.mock.method(pool, "connect", async (callback?: unknown) => {
    // pool.query checks a client out through the callback form, which is not a transaction.
    if (callback) return connect(callback);
    const client = await connect();
    if (wrapped.has(client)) return client;
    wrapped.add(client);
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
    let wroteJob = false;
    (client as unknown as { query: unknown }).query = async (...args: unknown[]) => {
      const text = typeof args[0] === "string" ? args[0] : "";
      if (text.includes("INTO ctf.monitor_jobs")) wroteJob = true;
      if (text === "COMMIT" && wroteJob && armed) {
        const held = armed;
        armed = null;
        held.reached();
        await held.gate;
      }
      if (text === "COMMIT" || text === "ROLLBACK") wroteJob = false;
      return query(...args);
    };
    return client;
  });
  const holdNextJobCommit = () => {
    let release = () => {};
    let reached = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const arrived = new Promise<void>((resolve) => (reached = resolve));
    armed = { reached, gate };
    return { arrived, release };
  };
  // Queueing work sends a wake. Run `seed` with a target that hears nothing, so the test's own
  // target sees only the wakes the test is about.
  const quietly = async <T>(seed: () => Promise<T>) => {
    const url = process.env.MONITOR_WORK_URL;
    process.env.MONITOR_WORK_URL = "http://127.0.0.1:1/api/monitor/work";
    try {
      return await seed();
    } finally {
      if (url === undefined) delete process.env.MONITOR_WORK_URL;
      else process.env.MONITOR_WORK_URL = url;
    }
  };
  const reviews = async () =>
    Number((await pool.query("SELECT count(*) FROM ctf.monitor_reviews")).rows[0].count);
  const reset = async () => {
    await pool.query("TRUNCATE ctf.games CASCADE");
    await pool.query("UPDATE ctf.worker_slots SET lease_until='-infinity', token=NULL");
    investigations.held = null;
    investigations.onClassify = () => {};
    armed = null;
    ahead = 0;
    logged.length = 0;
  };
  return {
    pool,
    logged,
    investigations,
    queueReview,
    seedGame,
    reviews,
    holdNextJobCommit,
    quietly,
    reset,
    skipAhead: (ms: number) => void (ahead += ms),
    // Holds every investigation until the returned release is called.
    hold: () => {
      let release = () => {};
      investigations.held = new Promise<void>((resolve) => (release = resolve));
      return release;
    },
  };
}
