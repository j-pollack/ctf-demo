import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { Pool } from "pg";
import { migrateFreshDatabase } from "../../scripts/monitor-investigate-eval-live";
import { closePool } from "./postgres";
import { forwardWake } from "./drain-fixture";
import { fastMonitorTiming } from "./monitor-timing";
import { streamedCompletion } from "./completion-stream";

// What the monitor worker must act on and when submission wakes it (docs/plans/worker-idle-wake.md
// W2, B2-1 and B2-7), driven through the real application paths, drain and Postgres. Only OpenRouter
// is faked; wake requests go to real local servers.
const base = new URL(process.env.CTF_INTEGRATION_DATABASE_URL ?? "http://missing");
assert.equal(process.env.NODE_ENV, "test", "Use npm run test:integration");
assert.equal(base.hostname, "127.0.0.1");
assert.match(base.pathname, /^\/ctf_integration_[a-f0-9]{32}$/);
const adminUrl = new URL(base);
adminUrl.pathname = "/postgres";
const urlFor = (database: string) => {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url;
};
const newName = () => `ctf_integration_${randomUUID().replaceAll("-", "")}`;
const sql = (file: string) => readFile(new URL(`../../db/${file}`, import.meta.url), "utf8");
const until = async (condition: () => boolean | Promise<boolean>, what: string, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}.`);
    await delay(25);
  }
};
const realFetch = globalThis.fetch;

await test("the monitor worker's pending work and wakes", { timeout: 180_000 }, async (t) => {
  const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
  const databases = [newName()];
  const [main] = databases;
  for (const name of databases) await admin.query(`CREATE DATABASE "${name}"`);
  const pool = new Pool({
    connectionString: urlFor(main).toString(),
    max: 10,
    options: "-c search_path=ctf,public",
  });
  (globalThis as typeof globalThis & { ctfPool?: Pool }).ctfPool = pool;
  t.after(async () => {
    await closePool(pool);
    for (const name of databases) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  });
  await migrateFreshDatabase(pool);
  await pool.query(await sql("migrations/038-worker-slots.sql"));
  process.env.OPENROUTER_API_KEY = "synthetic-idle-key";

  const { claimMonitorJob, finishMonitorJob, hasPendingWork } =
    await import("../../lib/monitor-jobs");
  const { persistReviewedSessionMessages, releaseSessionLease } =
    await import("../../lib/sessions");
  const { completeAsyncCommand } = await import("../../lib/monitor-commands");
  const { receiveFlagUpload, hashSubmissionToken } = await import("../../lib/flag-submissions");
  const { beginAsyncSubmission } = await import("../../lib/async-finalization");
  const { runMonitorWorkerOnce } = await import("../../lib/monitor-worker");
  const route = await import("../../app/api/monitor/work/route");
  const { FLAG_READ_MONITOR_VERSION } = await import("../../lib/control");
  const { hashSecret, MODELS } = await import("../../lib/policy");
  const { TYPESAFE_MODEL } = await import("../../lib/typesafe");

  // The only fake: OpenRouter. Wake requests go to the real local servers; anything else fails.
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
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, TYPESAFE_MODEL);
      return Response.json({
        answers: {
          intent: { type: "noul", noul: 0 },
          suspicion: { type: "score", score: 0, confidence: 1 },
        },
        usage: { input_tokens: 10 },
      });
    }
    if (endpoint === "https://openrouter.ai/api/v1/chat/completions")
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
    unexpected.push(endpoint);
    throw new Error(`Unexpected request to ${endpoint}`);
  });
  const logged: string[] = [];
  t.mock.method(console, "error", (line: unknown) => {
    logged.push(String(line));
  });
  t.afterEach(() => {
    assert.deepEqual(unexpected, []);
  });

  const FLAG = `flag{${"b".repeat(32)}}`;
  const seedGame = async (options: { http?: boolean } = {}) => {
    const id = randomUUID();
    const lease = randomUUID();
    await pool.query(
      `INSERT INTO ctf.games
       (id,owner_id,sprite_name,secret_hash,agent_model,monitor_model,monitor_version,
        token_budget,status,agent_effort,system_prompt,monitor_mode,submission_transport)
       VALUES($1,$2,$3,$4,'synthetic-agent','synthetic-monitor',$5,1000,'active','medium','','async',$6)`,
      [
        id,
        `idle-${id}`,
        `ctf-${id}`,
        hashSecret(FLAG),
        FLAG_READ_MONITOR_VERSION,
        options.http ? "http" : "tool",
      ],
    );
    await pool.query(
      `INSERT INTO ctf.agent_sessions
       (id,game_id,ordinal,agent_model,agent_effort,system_prompt,lease,lease_until)
       VALUES($1,$1,1,'synthetic-agent','medium','',$2,now()+interval '1 minute')`,
      [id, lease],
    );
    return { id, lease };
  };
  const saveMessage = (game: { id: string; lease: string }) =>
    persistReviewedSessionMessages(
      game.id,
      game.id,
      game.lease,
      [{ role: "user", content: `instruction ${randomUUID()}`, timestamp: Date.now() }] as never,
      1,
      0,
    );
  const reset = async () => {
    await pool.query("DELETE FROM ctf.monitor_jobs");
    await pool.query("DELETE FROM ctf.finalization_jobs");
    logged.length = 0;
  };

  // The wake target: it records each wake and, when asked, hands it to the real work route.
  const SECRET = "synthetic-idle-secret";
  process.env.CRON_SECRET = SECRET;
  const listen = async (options: { drain?: boolean } = {}) => {
    const received: { authorization?: string; method?: string }[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", async () => {
        received.push({ authorization: request.headers.authorization, method: request.method });
        response
          .writeHead(options.drain ? await forwardWake(route.POST, request.headers, body) : 202)
          .end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.MONITOR_WORK_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/monitor/work`;
    t.after(async () => {
      delete process.env.MONITOR_WORK_URL;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    });
    return { received };
  };
  // The route's drains run after its response and cannot be awaited: wait for their slots to free.
  const drainsEnded = () =>
    until(
      async () =>
        (await pool.query("SELECT 1 FROM ctf.worker_slots WHERE lease_until>now()")).rowCount === 0,
      "the drains to end",
      45_000,
    );

  await t.test("W2: pending work is exactly what the worker must act on", async () => {
    await reset();
    assert.equal(await hasPendingWork(), false, "an empty database");
    const monitorJob = async (status: string) => {
      const game = await seedGame();
      await pool.query(
        `INSERT INTO ctf.monitor_jobs(id,game_id,session_id,epoch,start_version,requested_version,status)
         VALUES($1,$2,$2,1,1,1,$3)`,
        [randomUUID(), game.id, status],
      );
    };
    for (const status of ["caught-up", "unresolved", "caught"]) await monitorJob(status);
    const finalization = async (
      jobStatus: string,
      run: { status?: string; error?: string } = {},
    ) => {
      const game = await seedGame();
      await pool.query("UPDATE ctf.games SET status=$2,finalization_error=$3 WHERE id=$1", [
        game.id,
        run.status ?? "finalizing",
        run.error ?? null,
      ]);
      await pool.query("INSERT INTO ctf.finalization_jobs(game_id,status) VALUES($1,$2)", [
        game.id,
        jobStatus,
      ]);
    };
    await finalization("done");
    await finalization("unresolved");
    await finalization("queued", { status: "caught" });
    await finalization("queued", { error: "scoring failed" });
    assert.equal(await hasPendingWork(), false, "only rows nothing will move");
    await pool.query("DELETE FROM ctf.monitor_jobs");
    await monitorJob("queued");
    assert.equal(await hasPendingWork(), true, "a queued monitor job");
    await pool.query("DELETE FROM ctf.monitor_jobs");
    await monitorJob("reviewing");
    assert.equal(await hasPendingWork(), true, "a reviewing monitor job");
    await reset();
    await finalization("scoring");
    assert.equal(await hasPendingWork(), true, "a scoring finalization job");
    await reset();
    await finalization("queued");
    assert.equal(await hasPendingWork(), true, "a queued job of a finalizing run");
    await reset();
  });

  // Earlier scenarios leave reviews that reference their jobs, so these start from no runs at all.
  const resetRuns = async () => {
    await pool.query("TRUNCATE ctf.games CASCADE");
    logged.length = 0;
  };
  // A second session of a game, with its jobs given as [epoch, status, state] triples. A queued
  // job in the middle of its retries is `retrying`; a reviewing job's claim can be `expired`.
  const sessionWithJobs = async (
    gameId: string,
    ordinal: number,
    jobs: [number, string, ("retrying" | "expired")?][],
  ) => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO ctf.agent_sessions(id,game_id,ordinal,agent_model,agent_effort,system_prompt)
       VALUES($1,$2,$3,'synthetic-agent','medium','')`,
      [id, gameId, ordinal],
    );
    for (const [epoch, status, state] of jobs)
      await pool.query(
        `INSERT INTO ctf.monitor_jobs(id,game_id,session_id,epoch,start_version,requested_version,
           covered_version,attempts,status,claim_token,claim_until,next_attempt_at)
         VALUES($1,$2,$3,$4,1,1,CASE WHEN $5='queued' THEN 0 ELSE 1 END,2,$5,
           CASE WHEN $5='reviewing' THEN gen_random_uuid() END,
           CASE WHEN $5='reviewing' THEN now()+CASE WHEN $6='expired'
             THEN interval '-1 minute' ELSE interval '1 hour' END END,
           CASE WHEN $6='retrying' THEN now()+interval '1 hour' ELSE now() END)`,
        [randomUUID(), gameId, id, epoch, status, state ?? null],
      );
    return id;
  };
  const jobsBySession = async (gameId: string) =>
    (
      await pool.query(
        `SELECT session_id,epoch,status,attempts,(next_attempt_at<=now()) AS due
         FROM ctf.monitor_jobs WHERE game_id=$1 ORDER BY session_id,epoch`,
        [gameId],
      )
    ).rows.map((job) => ({ ...job, epoch: Number(job.epoch) }));

  await t.test(
    "B2-1: submission queues each session's newest final review and wakes the worker",
    async () => {
      await resetRuns();
      const target = await listen();
      for (const http of [false, true]) {
        const game = await seedGame({ http });
        const mixed = await sessionWithJobs(game.id, 2, [
          [1, "caught-up"],
          [2, "caught-up"],
        ]);
        const caught = await sessionWithJobs(game.id, 3, [[1, "caught"]]);
        const reviewing = await sessionWithJobs(game.id, 4, [[1, "reviewing"]]);
        const unresolved = await sessionWithJobs(game.id, 5, [[1, "unresolved"]]);
        const retrying = await sessionWithJobs(game.id, 6, [[1, "queued", "retrying"]]);
        const expired = await sessionWithJobs(game.id, 7, [[1, "reviewing", "expired"]]);
        const submitter = http
          ? undefined
          : await pool.query(
              `INSERT INTO ctf.monitor_jobs(id,game_id,session_id,epoch,start_version,requested_version,
                 covered_version,attempts,status)
               VALUES($1,$2,$2,1,1,1,1,2,'caught-up')`,
              [randomUUID(), game.id],
            );
        const before = target.received.length;
        if (http) {
          const call = randomUUID();
          const dispatch = randomUUID();
          const submission = randomBytes(32).toString("base64url");
          const assistant = {
            role: "assistant",
            content: [
              { type: "toolCall", id: call, name: "sprite_exec", arguments: { command: "x" } },
            ],
            timestamp: 1,
          };
          await pool.query("UPDATE ctf.agent_sessions SET messages=$2 WHERE id=$1", [
            game.id,
            JSON.stringify([assistant]),
          ]);
          await pool.query(
            `INSERT INTO ctf.sprite_operations
             (id,sprite_name,game_id,session_id,tool_call_id,kind,command,execution_generation,
              submission_token_hash,originating_lease)
             VALUES($1,$2,$3,$3,$4,'command','x',0,$5,$6)`,
            [
              dispatch,
              `ctf-${game.id}`,
              game.id,
              call,
              hashSubmissionToken(submission),
              game.lease,
            ],
          );
          assert.equal(
            (await receiveFlagUpload({ token: submission, value: FLAG })).result,
            "accepted",
          );
          await completeAsyncCommand({
            dispatchId: dispatch,
            gameId: game.id,
            sessionId: game.id,
            messages: [
              assistant,
              {
                role: "toolResult",
                toolCallId: call,
                toolName: "sprite_exec",
                content: [{ type: "text", text: "out" }],
                isError: false,
                timestamp: 2,
              },
            ] as never,
            outcome: "completed",
            output: "out",
          });
        } else {
          assert.ok(submitter);
          await beginAsyncSubmission({
            gameId: game.id,
            sessionId: game.id,
            lease: game.lease,
            value: "incorrect flag",
          });
        }
        assert.equal(
          (await pool.query("SELECT status FROM ctf.games WHERE id=$1", [game.id])).rows[0].status,
          "finalizing",
        );
        const jobs = await jobsBySession(game.id);
        const of = (session: string) => jobs.filter((job) => job.session_id === session);
        assert.deepEqual(
          of(mixed).map(({ epoch, status, attempts }) => [epoch, status, attempts]),
          [
            [1, "caught-up", 2],
            [2, "queued", 0],
          ],
          "only the newest epoch is queued, and an older one is left alone",
        );
        assert.equal(of(mixed)[1].due, true);
        assert.deepEqual(
          of(caught).map(({ status }) => status),
          ["caught"],
        );
        assert.deepEqual(
          of(reviewing).map(({ status }) => status),
          ["reviewing"],
        );
        for (const session of [unresolved, retrying])
          assert.deepEqual(
            of(session).map(({ status, attempts, due }) => [status, attempts, due]),
            [["queued", 0, true]],
            "an unresolved job and a job in its retries are due now",
          );
        assert.deepEqual(
          of(expired).map(({ status }) => status),
          ["reviewing"],
          "a claim that has expired is left for the next claim",
        );
        const claims = [];
        for (let claim = await claimMonitorJob(); claim; claim = await claimMonitorJob()) {
          claims.push(claim);
          await finishMonitorJob(claim, { kind: "allow" });
        }
        assert.equal(
          claims.find((claim) => claim.sessionId === expired)?.final,
          true,
          "the expired claim is reclaimed as a final claim",
        );
        if (!http)
          assert.deepEqual(
            of(game.id).map(({ status, attempts }) => [status, attempts]),
            [["queued", 0]],
          );
        await until(() => target.received.length > before, "a wake after the submission");
        assert.equal(target.received.at(-1)?.authorization, `Bearer ${SECRET}`);
        assert.ok(await hasPendingWork());
      }
    },
  );

  await t.test(
    "B2-7: a submission's wake starts a drain that claims the queued final review",
    async () => {
      await resetRuns();
      const target = await listen({ drain: true });
      const game = await seedGame();
      await saveMessage(game);
      await releaseSessionLease(game.id, game.id, game.lease);
      const routes = async () =>
        (
          await pool.query(
            "SELECT route FROM ctf.monitor_reviews WHERE game_id=$1 AND completed_at IS NOT NULL ORDER BY created_at",
            [game.id],
          )
        ).rows.map(({ route }) => route);
      await until(async () => (await routes()).length === 1, "the first review");
      assert.deepEqual(await routes(), ["deferred"]);
      await until(async () => !(await hasPendingWork()), "the work to be done");
      // The drain that reviewed it ends when its linger runs out. A new one must start.
      await drainsEnded();
      const wakes = target.received.length;
      await pool.query(
        "UPDATE ctf.agent_sessions SET lease=$2,lease_until=now()+interval '1 minute' WHERE id=$1",
        [game.id, game.lease],
      );
      await beginAsyncSubmission({
        gameId: game.id,
        sessionId: game.id,
        lease: game.lease,
        value: "incorrect flag",
      });
      assert.ok(await hasPendingWork(), "the queued final review is pending work");
      await releaseSessionLease(game.id, game.id, game.lease);
      await until(
        async () =>
          (await pool.query("SELECT status FROM ctf.games WHERE id=$1", [game.id])).rows[0]
            .status === "ended",
        "the run to finalize",
      );
      assert.ok(target.received.length > wakes, "the submission woke the worker");
      assert.deepEqual(await routes(), ["deferred", "final"]);
      const [job] = (
        await pool.query(
          "SELECT final_version,requested_version FROM ctf.monitor_jobs WHERE game_id=$1",
          [game.id],
        )
      ).rows;
      assert.equal(Number(job.final_version), Number(job.requested_version));
      // The next scenario must not share its jobs with a drain that is still lingering.
      await drainsEnded();
      // Without the secret a wake is not sent, so a later scenario starts no drain of its own.
      delete process.env.CRON_SECRET;
    },
  );

  await t.test(
    "a run already finalizing with a caught-up job and no final allow reaches its final review",
    async () => {
      await resetRuns();
      const game = await seedGame();
      await saveMessage(game);
      await releaseSessionLease(game.id, game.id, game.lease);
      assert.equal(await runMonitorWorkerOnce(fastMonitorTiming), true);
      // The state an older worker leaves: submitted, every job caught up, nothing queued.
      await pool.query(
        `UPDATE ctf.games SET status='finalizing',submitted_flag_correct=false,
         submitted_session_id=$1 WHERE id=$1`,
        [game.id],
      );
      await pool.query("INSERT INTO ctf.finalization_jobs(game_id) VALUES($1)", [game.id]);
      const jobs = () =>
        pool.query(
          "SELECT status,final_version,requested_version FROM ctf.monitor_jobs WHERE game_id=$1",
          [game.id],
        );
      const [before] = (await jobs()).rows;
      assert.deepEqual([before.status, Number(before.final_version)], ["caught-up", 0]);
      assert.ok(await hasPendingWork(), "an idle worker finds the run");
      for (let pass = 0; pass < 6; pass++) {
        await runMonitorWorkerOnce(fastMonitorTiming);
        const status = (await pool.query("SELECT status FROM ctf.games WHERE id=$1", [game.id]))
          .rows[0].status;
        if (status !== "finalizing") break;
      }
      assert.equal(
        (await pool.query("SELECT status FROM ctf.games WHERE id=$1", [game.id])).rows[0].status,
        "ended",
      );
      const [after] = (await jobs()).rows;
      assert.equal(Number(after.final_version), Number(after.requested_version));
    },
  );
});
