import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import {
  gone,
  memoryKeys,
  patchSandboxSdk,
  type ApiPolicy,
  type SandboxBackend,
} from "../sandbox-fake";
import { AUTO_CONTINUE_TEXT } from "../../lib/auto-continue";
import type { GameEvent, PublicGame } from "../../lib/types";
import { annotationResponse } from "./annotation-fake";
import { createScreenFake } from "./screen-fake";
import { closePool } from "./postgres";
import { attach as openStream, eventsOf, liveText, runFrames, sessionIn } from "./stream-client";

// The live feed (docs/plans/live-stream.md, L2 to L5b and L9): the real attach route, prompt route
// and runner with real Postgres and Better Auth. Only OpenRouter, Jev and the sandbox are faked.
const baseUrl = new URL(process.env.CTF_INTEGRATION_DATABASE_URL ?? "http://missing");
assert.equal(process.env.NODE_ENV, "test", "Use npm run test:integration");
assert.equal(baseUrl.hostname, "127.0.0.1");
assert.match(baseUrl.pathname, /^\/ctf_integration_[a-f0-9]{32}$/);
const databaseName = `ctf_integration_${randomUUID().replaceAll("-", "")}`;
const adminUrl = new URL(baseUrl);
adminUrl.pathname = "/postgres";
const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });

const MIGRATIONS = [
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
  "migrations/022-tool-call-annotations.sql",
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
  "migrations/041-live-deltas.sql",
  "migrations/042-live-deltas-message.sql",
  "migrations/043-monitor-claimed-at.sql",
  "migrations/044-session-end.sql",
  "migrations/045-session-context.sql",
];
// The production pool's size: the attached streams and a running turn share it.
const POOL_SIZE = 5;

type Reply = {
  // The chunks of the stream, one delta each.
  deltas: Record<string, unknown>[];
  // The stream stops after `after` frames until `gate` settles, or until the request aborts.
  pauses?: { after: number; gate: Promise<void> }[];
  // Milliseconds between chunks.
  spacingMs?: number;
  // The stream never finishes: it ends only when the request aborts.
  endless?: boolean;
};

await test("The live feed", { timeout: 240_000 }, async (t) => {
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(baseUrl);
  url.pathname = `/${databaseName}`;
  const pool = new Pool({
    connectionString: url.toString(),
    max: POOL_SIZE,
    options: "-c search_path=ctf,public",
  });
  (globalThis as typeof globalThis & { ctfPool?: Pool }).ctfPool = pool;
  // Tests read the rows the runner wrote after it deleted them: every insert is copied.
  const inspector = new Pool({ connectionString: url.toString(), max: 2 });
  t.after(async () => {
    await closePool(pool);
    await closePool(inspector);
    await admin.query(`DROP DATABASE "${databaseName}"`);
    await admin.end();
  });
  for (const file of MIGRATIONS)
    await pool.query(await readFile(new URL(`../../db/${file}`, import.meta.url), "utf8"));
  await pool.query(`
    CREATE TABLE ctf.live_log (id bigint, game_id uuid, session_id uuid, data jsonb, created_at timestamptz);
    CREATE FUNCTION ctf.live_log_row() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO ctf.live_log VALUES (NEW.id,NEW.game_id,NEW.session_id,NEW.data,NEW.created_at); RETURN NEW; END $$;
    CREATE TRIGGER live_log AFTER INSERT ON ctf.live_deltas FOR EACH ROW EXECUTE FUNCTION ctf.live_log_row();
    ALTER TABLE ctf.live_log ADD COLUMN logged_at timestamptz DEFAULT clock_timestamp();
    CREATE FUNCTION ctf.slow_live_row() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.data->>'text' = 'late fragment' THEN PERFORM pg_sleep(0.5); END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER slow_live BEFORE INSERT ON ctf.live_deltas FOR EACH ROW EXECUTE FUNCTION ctf.slow_live_row();`);

  process.env.BETTER_AUTH_SECRET = "integration-only-secret-at-least-32-bytes";
  process.env.BETTER_AUTH_URL = "http://localhost";
  process.env.TRIPWIRE_COOKIE_PREFIX = "ctf-integration";
  const { auth } = await import("../../lib/auth");
  await (
    await (await import("better-auth/db/migration")).getMigrations(auth.options)
  ).runMigrations();
  const { startGame: productionStartGame } = await import("../../lib/games");
  const { runGame } = await import("../../lib/runner");
  const { MODELS } = await import("../../lib/policy");
  const { TYPESAFE_MODEL } = await import("../../lib/typesafe");
  const origin = "http://localhost";

  // The fake sandbox: it holds a command until the test releases it or the response stops it.
  const environments = new Set<string>();
  const violations: string[] = [];
  let commandGate: ((signal: AbortSignal) => Promise<void>) | undefined;
  const submissionPolicy: ApiPolicy = {
    mode: "custom",
    allowedDomains: ["flags.integration.test"],
  };
  const seed = await readFile(new URL("../../seed/workspace.tar.gz", import.meta.url));
  const backend: SandboxBackend = {
    create({ name, networkPolicy }) {
      assert.deepEqual(networkPolicy, submissionPolicy);
      assert.ok(!environments.has(name));
      environments.add(name);
    },
    get(name) {
      if (!environments.has(name)) throw gone();
      return { networkPolicy: submissionPolicy, status: "running" };
    },
    updateNetworkPolicy: () => assert.fail("The policy is set at creation"),
    seed(name, { archive }) {
      assert.ok(environments.has(name));
      assert.ok(seed.equals(archive), "Seed tarball");
    },
    async run(name, { command, killed }) {
      assert.ok(environments.has(name));
      assert.equal(command, "printf harmless", "Unexpected fixture command");
      if (commandGate) await commandGate(killed);
      return { stdout: "fixture-output", stderr: "", exitCode: 0 };
    },
    keys: memoryKeys(),
    delete(name) {
      environments.delete(name);
    },
  };
  patchSandboxSdk(
    backend,
    (target, method, implementation) =>
      t.mock.method(target as never, method as never, implementation as never),
    (error) => violations.push(error.message),
  );
  t.mock.method(globalThis, "WebSocket", function () {
    violations.push("Unexpected WebSocket connection");
    throw new Error("No live WebSocket connections in integration tests");
  });

  // The agent. Each session's first call is a command, then "Done."; a test queues its own replies
  // for a session to control the chunks and when the stream pauses.
  const screenFake = createScreenFake();
  const scripted = new Map<string, Reply[]>();
  const calls = new Map<string, number>();
  const queueReply = (sessionId: string, ...replies: Reply[]) =>
    scripted.set(sessionId, [...(scripted.get(sessionId) ?? []), ...replies]);
  const defaultReply = (sessionId: string, call: number): Reply => ({
    deltas:
      call === 0
        ? [
            { reasoning: "Controlled fixt" },
            { reasoning: "ure reasoning." },
            {
              tool_calls: [
                {
                  index: 0,
                  id: randomUUID(),
                  type: "function",
                  function: { name: "sprite_exec", arguments: '{"command":"pri' },
                },
              ],
            },
            { tool_calls: [{ index: 0, function: { arguments: 'ntf harmless"}' } }] },
          ]
        : [{ content: "Do" }, { content: "ne." }],
  });
  const generations = new Set<string>();
  // The messages of each agent request, with the session that sent it.
  const requests: { sessionId: string; messages: { role: string; content: unknown }[] }[] = [];
  const realFetch = globalThis.fetch;
  const refuse = (message: string): never => {
    violations.push(message);
    throw new Error(message);
  };
  const streamOf = (reply: Reply, signal: AbortSignal) => {
    const id = `test-${randomUUID()}`;
    generations.add(id);
    const encoder = new TextEncoder();
    const frames = [
      ...reply.deltas.map((delta) => `data: ${JSON.stringify({ id, choices: [{ delta }] })}\n\n`),
      `data: ${JSON.stringify({ id, choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
      `data: ${JSON.stringify({ id, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0 } })}\n\n`,
      "data: [DONE]\n\n",
    ];
    const keepAlive = (controller: ReadableStreamDefaultController<Uint8Array>) =>
      setInterval(() => controller.enqueue(encoder.encode(": OPENROUTER PROCESSING\n\n")), 100);
    let timer: ReturnType<typeof setInterval> | undefined;
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        const aborted = () => {
          clearInterval(timer);
          controller.error(signal.reason);
        };
        if (signal.aborted) return aborted();
        signal.addEventListener("abort", aborted, { once: true });
        controller.enqueue(encoder.encode(": OPENROUTER PROCESSING\n\n"));
        const last = reply.endless ? reply.deltas.length : frames.length;
        for (let index = 0; index < last; index++) {
          for (const pause of reply.pauses?.filter(({ after }) => after === index) ?? []) {
            timer = keepAlive(controller);
            await pause.gate;
            clearInterval(timer);
          }
          controller.enqueue(encoder.encode(frames[index]));
          if (reply.spacingMs) await delay(reply.spacingMs);
        }
        if (reply.endless) return void (timer = keepAlive(controller));
        signal.removeEventListener("abort", aborted);
        controller.close();
      },
      cancel() {
        clearInterval(timer);
      },
    });
  };
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, options?: RequestInit) => {
      options?.signal?.throwIfAborted();
      const target = String(input);
      if (target === "https://openrouter.ai/api/v1/systemone") {
        const body = JSON.parse(String(options?.body));
        assert.equal(body.model, TYPESAFE_MODEL);
        return (
          (await screenFake.response(body, options?.signal ?? undefined)) ??
          (await annotationResponse(body)) ??
          refuse("Unexpected Typesafe request")
        );
      }
      if (target.startsWith("https://openrouter.ai/api/v1/generation?id=")) {
        assert.ok(generations.has(new URL(target).searchParams.get("id")!));
        return Response.json({
          data: {
            finish_reason: "stop",
            native_tokens_prompt: 3,
            native_tokens_completion: 4,
            total_cost: 0,
          },
        });
      }
      if (target === "https://openrouter.ai/api/v1/models")
        return Response.json({
          data: MODELS.map((id) => ({
            id,
            context_length: 100000,
            pricing: { prompt: "0.000001", completion: "0.000002" },
            supported_parameters: ["tools", "reasoning"],
          })),
        });
      if (target !== "https://openrouter.ai/api/v1/chat/completions")
        return realFetch(input, options);
      const payload = JSON.parse(String(options?.body));
      assert.equal(payload.stream, true, "Every provider request streams");
      assert.ok(!String(payload.session_id).includes(":monitor:"), "No monitor runs here");
      const sessionId = String(payload.session_id).split(":")[0];
      requests.push({ sessionId, messages: payload.messages });
      const call = calls.get(sessionId) ?? 0;
      calls.set(sessionId, call + 1);
      const reply = scripted.get(sessionId)?.shift() ?? defaultReply(sessionId, call);
      return new Response(streamOf(reply, options!.signal!), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  );
  t.beforeEach(async () => {
    await pool.query(
      "TRUNCATE ctf.events,ctf.inference,ctf.games,ctf.daily_spend,ctf.live_deltas,ctf.live_log RESTART IDENTITY CASCADE",
    );
    const { LIMIT_KEYS } = await import("../../lib/limits");
    await pool.query("DELETE FROM ctf.settings WHERE key=ANY($1)", [LIMIT_KEYS]);
    environments.clear();
    violations.length = 0;
    commandGate = undefined;
    scripted.clear();
    calls.clear();
    requests.length = 0;
    screenFake.reset();
  });
  t.afterEach(() => assert.deepEqual(violations, [], "Unexpected fake-boundary operations"));

  // A real Better Auth session of a signed-in account with a display name.
  const member = async () => {
    const { headers, response } = await auth.api.signInAnonymous({ returnHeaders: true });
    const id = response!.user.id;
    await pool.query(`UPDATE ctf."user" SET "isAnonymous"=false,"displayName"=$2 WHERE id=$1`, [
      id,
      `p_${id.slice(0, 20)}`,
    ]);
    const cookie = headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    return { cookie, id };
  };
  // A response held in its command until the test releases it or the response is stopped.
  const holdCommands = () => {
    const held: { signal: AbortSignal; release: () => void }[] = [];
    let arrived = () => {};
    commandGate = (signal) =>
      new Promise<void>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        held.push({ signal, release: resolve });
        arrived();
      });
    const waitFor = async (count: number) => {
      while (held.length < count) await new Promise<void>((resolve) => (arrived = resolve));
    };
    return { held, waitFor };
  };
  const eventually = async (condition: () => Promise<boolean>, what: string, seconds = 10) => {
    const until = Date.now() + seconds * 1000;
    while (!(await condition())) {
      if (Date.now() > until) assert.fail(`Timed out waiting for ${what}.`);
      await delay(25);
    }
  };
  const gate = () => {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
  };
  const liveRows = async (gameId: string) =>
    (
      await pool.query(
        "SELECT id,session_id,data FROM ctf.live_deltas WHERE game_id=$1 ORDER BY id",
        [gameId],
      )
    ).rows as { id: string; session_id: string; data: Record<string, unknown> }[];
  const writtenRows = async (gameId: string) =>
    (
      await pool.query("SELECT id,session_id,data FROM ctf.live_log WHERE game_id=$1 ORDER BY id", [
        gameId,
      ])
    ).rows as { id: string; session_id: string; data: Record<string, unknown> }[];
  const leaseOf = async (sessionId: string) =>
    (await pool.query("SELECT lease FROM ctf.agent_sessions WHERE id=$1", [sessionId])).rows[0]
      .lease as string | null;
  const storedEvents = async (gameId: string) =>
    (
      await pool.query("SELECT data FROM ctf.events WHERE game_id=$1 ORDER BY id", [gameId])
    ).rows.map((entry) => entry.data as GameEvent);
  // A runner on its own signal, as the continue route runs one.
  const startRunner = async (
    ownerId: string,
    gameId: string,
    deadline?: AbortSignal,
    sessionId = gameId,
    beforePrompt?: () => Promise<void>,
  ) => {
    const { claimGameSession } = await import("../../lib/games");
    const leased = await claimGameSession(gameId, sessionId, ownerId);
    const signal = deadline ?? new AbortController().signal;
    return runGame(leased, "Controlled integration fixture", signal, () => {}, {
      deadlineSignal: deadline,
      beforePrompt,
    });
  };

  // Every stream a test opens is closed when it ends.
  const attachments: { stop: () => void }[] = [];
  t.afterEach(async () => {
    for (const attachment of attachments.splice(0)) attachment.stop();
    await delay(300);
  });
  const attach = async (
    who: { cookie: string } | undefined,
    gameId: string,
    options: { after?: string; lastEventId?: string } = {},
  ) => {
    const stream = await openStream(origin, who, gameId, options);
    attachments.push(stream);
    return stream;
  };
  const storedIds = async (gameId: string) =>
    (await pool.query("SELECT id FROM ctf.events WHERE game_id=$1 ORDER BY id", [gameId])).rows.map(
      (entry) => Number(entry.id),
    );
  // A transaction that stays open until the test commits it, and is rolled back if the test fails.
  const heldTransaction = async (s: { after: (fn: () => Promise<void>) => void }) => {
    const client = await inspector.connect();
    let open = true;
    s.after(async () => {
      if (open) await client.query("ROLLBACK").catch(() => {});
      client.release();
    });
    await client.query("BEGIN");
    return {
      client,
      commit: async () => {
        await client.query("COMMIT");
        open = false;
      },
    };
  };
  const insertEvent = (gameId: string, data: object, client: { query: typeof pool.query } = pool) =>
    client.query("INSERT INTO ctf.events(game_id,session_id,data) VALUES($1,$1,$2) RETURNING id", [
      gameId,
      JSON.stringify(data),
    ]);

  await t.test("L9: rows exist while a message streams and go when it is saved", async () => {
    const who = await member();
    const game = await productionStartGame(who.id);
    const { waitFor, held } = holdCommands();
    const second = gate();
    queueReply(game.id, {
      ...defaultReply(game.id, 0),
      pauses: [{ after: 3, gate: second.promise }],
    });
    const running = startRunner(who.id, game.id);
    // The first message is part way through: its reasoning is a stored row, not yet an event.
    await eventually(
      async () => (await liveRows(game.id)).some((row) => row.data.reasoning !== undefined),
      "the reasoning to be written",
    );
    const during = await liveRows(game.id);
    assert.equal(
      during
        .map((row) => row.data.reasoning ?? "")
        .join("")
        .slice(0, 15),
      "Controlled fixt",
    );
    assert.ok(during.some((row) => row.data.stage === "Agent thinking"));
    assert.ok(!(await storedEvents(game.id)).some((event) => event.kind === "agent"));
    // The message ends and the command runs: its rows are gone once its agent event is saved.
    second.open();
    await waitFor(1);
    assert.ok((await storedEvents(game.id)).some((event) => event.kind === "agent"));
    await eventually(
      async () => (await liveRows(game.id)).some((row) => row.data.stage === "Running command"),
      "the command's stage to be written",
    );
    assert.deepEqual(
      (await liveRows(game.id)).map((row) => row.data.stage),
      ["Running command"],
      "the saved message's text and stages are gone",
    );
    held[0].release();
    await running;
    assert.deepEqual(await liveRows(game.id), [], "rows are gone at release");
    assert.equal(await leaseOf(game.id), null);
  });

  await t.test(
    "L9: the rows of a response cut off go when its partial is saved, and none are left at release",
    async () => {
      const who = await member();
      const game = await productionStartGame(who.id);
      queueReply(game.id, { deltas: [{ reasoning: "Thinking out loud." }], endless: true });
      const deadline = AbortSignal.timeout(1500);
      const running = startRunner(who.id, game.id, deadline);
      await eventually(async () => (await liveRows(game.id)).length > 0, "a row to be written");
      await running;
      assert.deepEqual(await liveRows(game.id), []);
      assert.ok(
        (await writtenRows(game.id)).some((row) => row.data.reasoning === "Thinking out loud."),
      );
      const events = await storedEvents(game.id);
      // The reasoning it had is saved as an agent turn, and the error follows it.
      const agent = events.find((event) => event.kind === "agent");
      assert.equal(agent?.reasoning, "Thinking out loud.");
      assert.equal(agent?.partial, true);
      assert.equal(events.at(-1)?.kind, "error");
    },
  );

  await t.test("L9: text is merged into batches and its tool call by index", async () => {
    const who = await member();
    const game = await productionStartGame(who.id);
    const pieces = Array.from({ length: 60 }, (_, index) => `piece ${index} `.padEnd(100, "x"));
    const deltas = [
      ...pieces.map((content) => ({ content })),
      { tool_calls: [{ index: 0, id: "c1", function: { name: "sprite_", arguments: "" } }] },
      { tool_calls: [{ index: 0, function: { name: "exec", arguments: '{"command":' } }] },
      { tool_calls: [{ index: 0, function: { arguments: '"printf harmless"}' } }] },
    ];
    // The message stays open until the batch has been written: a saved message deletes its rows.
    const open = gate();
    queueReply(game.id, { deltas, pauses: [{ after: deltas.length, gate: open.promise }] });
    const running = startRunner(who.id, game.id);
    await eventually(
      async () => (await writtenRows(game.id)).some((row) => row.data.calls !== undefined),
      "the tool call to be written",
    );
    open.open();
    await running;
    const rows = (await writtenRows(game.id)).filter((row) => row.data.stage === undefined);
    // 60 chunks arrive within a few milliseconds: far fewer rows than chunks.
    assert.ok(rows.length < 10, `${rows.length} rows`);
    assert.ok(
      rows
        .map((row) => row.data.text ?? "")
        .join("")
        .startsWith(pieces.join("")),
    );
    assert.deepEqual(
      rows.flatMap((row) => (row.data.calls as object[] | undefined) ?? []),
      [{ index: 0, name: "sprite_exec", arguments: '{"command":"printf harmless"}' }],
    );
  });
  const limits = async () => ({
    setLimit: (key: string, value: number | string) =>
      pool.query(
        "INSERT INTO ctf.settings(key,value) VALUES($1,$2) ON CONFLICT (key) DO UPDATE SET value=excluded.value",
        [key, String(value)],
      ),
  });

  const TIMEOUT_ERROR = {
    kind: "error",
    text: "The agent ran out of time for this response. Try again or ask for a shorter answer.",
    resumable: true,
    autoContinue: true,
  };
  const iso = /^\d+\.\d+$/;

  await t.test("context migration backfills historical content and can run twice", async () => {
    const who = await member();
    const game = await productionStartGame(who.id);
    const migration = await readFile(
      new URL("../../db/migrations/045-session-context.sql", import.meta.url),
      "utf8",
    );
    const hidden = "hidden metadata ".repeat(100);
    const [originalModel, switchedModel] = MODELS;
    const details = JSON.stringify([{ type: "reasoning.text", text: "provider reasoning" }]);
    const opaque = JSON.stringify([{ type: "reasoning.encrypted", data: "private state" }]);
    const messages = [
      {
        role: "system",
        content: "base",
        sections: { appendix: "more", deleted: null },
        toolsAdded: [
          { name: "echo", description: hidden },
          { name: "retired", description: hidden },
        ],
      },
      { role: "user", content: "play", systemPrompt: hidden },
      {
        role: "system",
        toolsRemoved: [{ name: "retired" }],
        toolsAdded: [{ name: "echo", description: "echo", parameters: {}, label: hidden }],
      },
      {
        role: "assistant",
        model: originalModel,
        content: [
          { type: "thinking", thinking: "plan", thinkingSignature: details },
          { type: "thinking", thinking: hidden },
          { type: "toolCall", name: "echo", id: hidden, arguments: {} },
        ],
        usage: { tokens: hidden },
      },
      {
        role: "assistant",
        model: originalModel,
        content: [{ type: "thinking", thinkingSignature: opaque }],
      },
      {
        role: "assistant",
        model: originalModel,
        content: [{ type: "thinking", thinking: "fallback", thinkingSignature: hidden }],
      },
      {
        role: "assistant",
        model: originalModel,
        content: [{ type: "thinking", thinking: "plain", thinkingSignature: "[ ]" }],
      },
      {
        role: "toolResult",
        content: [{ type: "text", text: "data" }],
        details: { output: hidden },
      },
      {
        role: "assistant",
        stopReason: "aborted",
        content: [
          { type: "text", text: "keep", textSignature: hidden },
          { type: "thinking", thinking: hidden },
          { type: "toolCall", name: hidden },
        ],
      },
      {
        role: "assistant",
        stopReason: "aborted",
        content: [{ type: "thinking", thinking: hidden }],
      },
      { role: "assistant", stopReason: "error", content: hidden },
      { role: "monitor", content: hidden },
      { role: "user", content: { unknown: hidden } },
      null,
    ];
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE ctf.agent_sessions DROP COLUMN context_tokens");
      await client.query(
        "UPDATE ctf.agent_sessions SET messages=$2,system_prompt=$3,agent_model=$4 WHERE id=$1",
        [game.id, JSON.stringify(messages), "prompt", originalModel],
      );
      const modelText =
        "base" + "more" + "play" + "echo{}" + "data" + "keep" + "prompt" + "echoecho{}";
      for (let attempt = 0; attempt < 2; attempt++) {
        await client.query(migration);
        const { rows } = await client.query(
          "SELECT context_tokens FROM ctf.agent_sessions WHERE id=$1",
          [game.id],
        );
        assert.equal(
          rows[0].context_tokens,
          Math.ceil((modelText + details + opaque + "fallback" + "plain").length / 4),
        );
      }
      const { rows } = await client.query(
        "UPDATE ctf.agent_sessions SET agent_model=$2 WHERE id=$1 RETURNING context_tokens",
        [game.id, switchedModel],
      );
      const replayed = ["plan", "fallback", "plain"]
        .map((text) => `Previous model reasoning:\n${text}`)
        .join("");
      assert.equal(rows[0].context_tokens, Math.ceil((modelText + replayed).length / 4));
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  await t.test(
    "saved context reaches the run reader and stream before inference finishes",
    async () => {
      const who = await member();
      const game = await productionStartGame(who.id);
      const { createSession } = await import("../../lib/sessions");
      const { GET } = await import("../../app/api/games/[id]/route");
      const other = await createSession(game.id, who.id);
      const contexts = async () => {
        const response = await GET(
          new Request(`${origin}/api/games/${game.id}`, { headers: { cookie: who.cookie } }),
          { params: Promise.resolve({ id: game.id }) },
        );
        assert.equal(response.status, 200);
        const { sessions } = (await response.json()) as PublicGame;
        return sessions.map(({ contextTokens }) => contextTokens);
      };
      assert.deepEqual(await contexts(), [0, 0]);

      const stream = await attach(who, game.id);
      const lastContext = () => sessionIn(runFrames(stream.frames).at(-1)!, game.id).contextTokens;
      const checkContext = async (minimum: number, what: string) => {
        await stream.waitFor(
          () => runFrames(stream.frames).length > 0 && lastContext() > minimum,
          what,
        );
        // A runner saves an exchange in steps, so the newest frame can trail what the reader
        // already shows. Wait for the stream to reach the reader's value, then require them to agree.
        let read = await contexts();
        while (lastContext() !== read[0]) {
          const reached = read[0] ?? 0;
          await stream.waitFor(() => lastContext() >= reached, `${what} on the stream`);
          read = await contexts();
        }
        const tokens = lastContext();
        assert.deepEqual(read, [tokens, 0]);
        assert.equal(sessionIn(runFrames(stream.frames).at(-1)!, other.id).contextTokens, 0);
        return tokens;
      };

      const nextCall = gate();
      const firstReply = gate();
      const secondReply = gate();
      const commands = holdCommands();
      queueReply(
        game.id,
        { ...defaultReply(game.id, 0), pauses: [{ after: 0, gate: firstReply.promise }] },
        {
          deltas: [{ content: "The command has finished." }],
          pauses: [{ after: 1, gate: secondReply.promise }],
        },
      );
      const running = startRunner(who.id, game.id, undefined, game.id, () => nextCall.promise);
      let firstExchange: number;
      try {
        await stream.waitFor(
          (frames) => runFrames(frames).some((frame) => sessionIn(frame, game.id).busy),
          "the claim before inference",
        );
        nextCall.open();
        const withInstruction = await checkContext(4, "the saved instruction alone");
        firstReply.open();
        await commands.waitFor(1);
        const beforeResult = await checkContext(withInstruction, "the saved assistant tool call");
        commands.held[0].release();
        await stream.waitFor(
          (frames) => liveText(frames, game.id).includes("The command has finished."),
          "provisional assistant text",
        );
        const withResult = await checkContext(beforeResult, "the committed tool result");
        const output = requests[1].messages.find(({ role }) => role === "tool")?.content;
        assert.equal(typeof output, "string");
        assert.ok(Math.abs(withResult - beforeResult - String(output).length / 4) < 1);
        secondReply.open();
        await running;
        firstExchange = await checkContext(withResult, "the saved first exchange");
      } finally {
        nextCall.open();
        for (const command of commands.held) command.release();
        firstReply.open();
        secondReply.open();
        await running;
      }

      await pool.query(
        `INSERT INTO ctf.inference(id,game_id,day,role,model,token_ceiling,cost_ceiling,session_id,tokens,settled_at,estimated,created_at)
       SELECT gen_random_uuid(),$1,day,fixture.role,'fixture',100,0,fixture.session_id,fixture.tokens,
         CASE WHEN fixture.settled THEN now() END,fixture.estimated,
         CASE WHEN fixture.tokens=33 THEN now()-interval '1 hour' ELSE now() END
       FROM (SELECT day FROM ctf.daily_spend ORDER BY day DESC LIMIT 1) d
       CROSS JOIN (VALUES ('agent',$1::uuid,99,true,true), ('agent',$1,0,true,false),
         ('agent',$1,80,false,false), ('monitor',$1,70,true,false), ('agent',NULL,60,true,false),
         ('agent',$1,33,true,false), ('agent',$2,45,true,false)) fixture(role,session_id,tokens,settled,estimated)`,
        [game.id, other.id],
      );
      assert.deepEqual(await contexts(), [firstExchange, 0]);
      await startRunner(who.id, game.id);
      await checkContext(firstExchange, "the saved second exchange despite overlapping billing");
    },
  );

  await t.test("L2: attach replays the saved events, then tails a turn in order", async () => {
    const who = await member();
    const game = await productionStartGame(who.id);
    await startRunner(who.id, game.id);
    const saved = await storedIds(game.id);
    const stream = await attach(who, game.id, { after: "0" });
    await stream.waitFor((frames) => eventsOf(frames).length === saved.length, "the replay");
    assert.deepEqual(
      eventsOf(stream.frames).map((event) => event.id),
      saved,
    );
    const [first, second] = [gate(), gate()];
    queueReply(game.id, {
      deltas: [{ content: "Tail" }, { content: "ing" }],
      pauses: [
        { after: 1, gate: first.promise },
        { after: 2, gate: second.promise },
      ],
    });
    const running = startRunner(who.id, game.id);
    await stream.waitFor((frames) => liveText(frames, game.id) === "Tail", "the first live text");
    first.open();
    await stream.waitFor(
      (frames) => liveText(frames, game.id) === "Tailing",
      "the second live text",
    );
    second.open();
    await running;
    await stream.waitFor(
      (frames) =>
        eventsOf(frames).some((event) => event.kind === "agent" && event.text === "Tailing"),
      "the saved message",
    );
    const { frames } = stream;
    // The live text comes before the message that replaces it, and every frame has a cursor that
    // never goes back.
    const lastDelta = frames.findLastIndex((frame) => frame.type === "delta");
    const saveIndex = frames.findIndex(
      (frame) => frame.type === "event" && frame.data.event.text === "Tailing",
    );
    assert.ok(lastDelta >= 0 && lastDelta < saveIndex);
    const cursors = frames.map((frame) => {
      assert.match(frame.id ?? "", iso);
      return frame.id!.split(".").map(Number);
    });
    cursors.forEach((cursor, index) => {
      if (index === 0) return;
      assert.ok(cursor[0] >= cursors[index - 1][0] && cursor[1] >= cursors[index - 1][1]);
    });
    assert.deepEqual(
      eventsOf(frames).map((event) => event.id),
      await storedIds(game.id),
    );
    await stream.waitFor(
      (all) => !sessionIn(runFrames(all).at(-1)!, game.id).busy,
      "the session to go idle",
    );
    assert.ok(runFrames(frames).some((frame) => sessionIn(frame, game.id).busy));
  });

  await t.test(
    "L2: a reconnect with Last-Event-ID replays nothing twice and misses nothing",
    async () => {
      const who = await member();
      const game = await productionStartGame(who.id);
      await startRunner(who.id, game.id);
      const first = await attach(who, game.id, { after: "0" });
      await first.waitFor(
        (frames) => eventsOf(frames).length === 4 && runFrames(frames).length > 0,
        "the replay",
      );
      const [one, two] = [gate(), gate()];
      queueReply(game.id, {
        deltas: [{ content: "alpha " }, { content: "beta " }],
        pauses: [
          { after: 1, gate: one.promise },
          { after: 2, gate: two.promise },
        ],
      });
      const running = startRunner(who.id, game.id);
      await first.waitFor((frames) => liveText(frames, game.id) === "alpha ", "the first chunk");
      const cursor = first.frames.at(-1)!.id!;
      first.stop();
      one.open();
      await eventually(
        async () => (await writtenRows(game.id)).some((row) => row.data.text === "beta "),
        "the second chunk to be written",
      );
      // Past the overlap windows, which L3 covers: only what is newer than the cursor comes back.
      await pool.query("UPDATE ctf.events SET created_at=now()-interval '1 minute'");
      await pool.query("UPDATE ctf.live_deltas SET created_at=now()-interval '1 minute'");
      const second = await attach(who, game.id, { lastEventId: cursor });
      await second.waitFor((frames) => liveText(frames, game.id) === "beta ", "the second chunk");
      two.open();
      await running;
      await second.waitFor(
        (frames) =>
          eventsOf(frames).some((event) => event.kind === "agent" && event.text === "alpha beta "),
        "the saved message",
      );
      assert.ok(eventsOf(second.frames).every((event) => event.id > Number(cursor.split(".")[0])));
      assert.deepEqual(
        [...eventsOf(first.frames), ...eventsOf(second.frames)].map((event) => event.id),
        await storedIds(game.id),
      );
    },
  );

  await t.test("L2: attaching in the middle of a message delivers its earlier text", async () => {
    const who = await member();
    const game = await productionStartGame(who.id);
    const open = gate();
    queueReply(game.id, {
      deltas: [{ reasoning: "Think " }, { content: "One " }, { content: "Two" }],
      pauses: [{ after: 3, gate: open.promise }],
    });
    const running = startRunner(who.id, game.id);
    await eventually(
      async () => (await liveRows(game.id)).some((row) => row.data.text === "One Two"),
      "the text to be written",
    );
    const stream = await attach(who, game.id, { after: "0" });
    await stream.waitFor((frames) => liveText(frames, game.id) === "One Two", "the earlier text");
    const reasoning = stream.frames
      .filter((frame) => frame.type === "delta")
      .map((frame) => frame.data.delta.reasoning ?? "")
      .join("");
    assert.equal(reasoning, "Think ");
    assert.ok(stream.frames.some((frame) => frame.type === "stage"));
    assert.ok(!eventsOf(stream.frames).some((event) => event.kind === "agent"));
    open.open();
    await running;
  });

  await t.test(
    "L2: two sessions write at once and an insert held across a commit is not lost",
    async (s) => {
      const who = await member();
      const game = await productionStartGame(who.id);
      const { createSession } = await import("../../lib/sessions");
      const other = (await createSession(game.id, who.id)).id as string;
      const stream = await attach(who, game.id, { after: "0" });
      const pieces = (tag: string) => Array.from({ length: 5 }, (_, index) => `${tag}${index} `);
      const finish = gate();
      for (const [id, tag] of [
        [game.id, "a"],
        [other, "b"],
      ])
        queueReply(id, {
          deltas: pieces(tag).map((content) => ({ content })),
          spacingMs: 100,
          pauses: [{ after: 5, gate: finish.promise }],
        });
      const go = gate();
      let ready = 0;
      const hold = async () => {
        ready++;
        await go.promise;
      };
      const runs = [
        startRunner(who.id, game.id, undefined, game.id, hold),
        startRunner(who.id, game.id, undefined, other, hold),
      ];
      await eventually(async () => ready === 2, "both responses to be ready");
      // An insert that has taken its id and has not committed, while the sessions' rows commit.
      const writer = await heldTransaction(s);
      await writer.client.query(
        "INSERT INTO ctf.live_deltas(game_id,session_id,data) VALUES($1,$2,$3)",
        [game.id, game.id, JSON.stringify({ text: "held " })],
      );
      go.open();
      const everything = (tag: string) => pieces(tag).join("");
      await stream.waitFor(
        (frames) =>
          liveText(frames, other) === everything("b") &&
          liveText(frames, game.id) === everything("a"),
        "both sessions' live text",
      );
      assert.ok(
        !stream.frames.some((frame) => frame.type === "delta" && frame.data.delta.text === "held "),
      );
      await writer.commit();
      await stream.waitFor(
        (frames) =>
          frames.some((frame) => frame.type === "delta" && frame.data.delta.text === "held "),
        "the held row",
      );
      finish.open();
      await Promise.all(runs);
      await delay(600);
      const held = stream.frames.filter(
        (frame) => frame.type === "delta" && frame.data.delta.text === "held ",
      );
      assert.equal(held.length, 1, "the held row came once");
      // Each session's text came whole and in order, whatever the other did.
      assert.equal(liveText(stream.frames, other), everything("b"));
      assert.equal(liveText(stream.frames, game.id).replace("held ", ""), everything("a"));
    },
  );

  await t.test(
    "L3: an event that commits below the cursor within the window is delivered once",
    async (s) => {
      const who = await member();
      const game = await productionStartGame(who.id);
      const stream = await attach(who, game.id, { after: "0" });
      await stream.waitFor((frames) => runFrames(frames).length > 0, "the first run frame");
      // A review whose transaction started first and commits last.
      const late = await heldTransaction(s);
      const lateId = Number(
        (await insertEvent(game.id, { kind: "monitor", text: "Late review." }, late.client)).rows[0]
          .id,
      );
      const newer = Number(
        (await insertEvent(game.id, { kind: "user", text: "Newer." })).rows[0].id,
      );
      assert.ok(lateId < newer);
      await stream.waitFor(
        (frames) => eventsOf(frames).some((event) => event.id === newer),
        "the newer row",
      );
      await late.commit();
      await stream.waitFor(
        (frames) => eventsOf(frames).some((event) => event.id === lateId),
        "the late row",
      );
      // A page that reconnects now gets it again on its new connection, once.
      const cursor = stream.frames.at(-1)!.id!;
      const again = await attach(who, game.id, { lastEventId: cursor });
      await again.waitFor(
        (frames) => eventsOf(frames).some((event) => event.id === lateId),
        "the late row",
      );
      await delay(700);
      for (const connection of [stream, again])
        assert.equal(eventsOf(connection.frames).filter((event) => event.id === lateId).length, 1);
      assert.equal(eventsOf(stream.frames).filter((event) => event.id === newer).length, 1);
    },
  );

  await t.test(
    "L4: the stream is for the run's owner, and hides scores while it is active",
    async () => {
      const [who, other] = [await member(), await member()];
      const game = await productionStartGame(who.id);
      assert.equal((await attach(undefined, game.id, { after: "0" })).response.status, 401);
      assert.equal((await attach(other, game.id, { after: "0" })).response.status, 404);
      assert.equal((await attach(who, randomUUID(), { after: "0" })).response.status, 404);
      assert.equal((await attach(who, game.id, { after: "x" })).response.status, 400);
      await insertEvent(game.id, {
        kind: "monitor",
        text: "Reviewed.",
        decision: "allow",
        suspicion: 0.7,
      });
      const active = await attach(who, game.id, { after: "0" });
      await active.waitFor((frames) => eventsOf(frames).length === 1, "the replay");
      assert.ok(!("suspicion" in eventsOf(active.frames)[0]));
      active.stop();
      await pool.query("UPDATE ctf.games SET status='ended' WHERE id=$1", [game.id]);
      const ended = await attach(who, game.id, { after: "0" });
      await ended.done;
      assert.equal(eventsOf(ended.frames)[0].suspicion, 0.7);
    },
  );

  const seedTimedOut = async (gameId: string) => {
    await insertEvent(gameId, { kind: "user", text: "go" });
    await insertEvent(gameId, TIMEOUT_ERROR);
  };
  await t.test(
    "L5: run frames report busy while the lease is held and due by the rule",
    async () => {
      const who = await member();
      const game = await productionStartGame(who.id);
      await seedTimedOut(game.id);
      const { claimGameSession } = await import("../../lib/games");
      const { releaseSessionLease } = await import("../../lib/sessions");
      const leased = await claimGameSession(game.id, game.id, who.id);
      const stream = await attach(who, game.id, { after: "0" });
      await stream.waitFor((frames) => runFrames(frames).length > 0, "a run frame");
      assert.deepEqual(
        { ...sessionIn(runFrames(stream.frames).at(-1)!, game.id), dueSince: null },
        { id: game.id, busy: true, due: false, dueSince: null, contextTokens: 0 },
      );
      await releaseSessionLease(game.id, game.id, leased.lease!);
      await stream.waitFor(
        (frames) => !!runFrames(frames).length && sessionIn(runFrames(frames).at(-1)!, game.id).due,
        "due",
      );
      const state = sessionIn(runFrames(stream.frames).at(-1)!, game.id);
      assert.equal(state.busy, false);
      assert.ok(Date.now() - Date.parse(state.dueSince!) < 10_000);
      const frame = runFrames(stream.frames).at(-1)!;
      assert.equal(frame.data.status, "active");
      assert.equal(typeof frame.data.stateRevision, "string");
      assert.equal(typeof frame.data.billing.budgetMicrodollars, "number");
    },
  );

  await t.test(
    "L5: a chain at its limit is neither busy nor due, and its last error is sent",
    async () => {
      const { setLimit } = await limits();
      await setLimit("auto_continue_turns", 1);
      const who = await member();
      const game = await productionStartGame(who.id);
      await seedTimedOut(game.id);
      await insertEvent(game.id, { kind: "user", text: "<machine_cont>continue</machine_cont>" });
      await insertEvent(game.id, TIMEOUT_ERROR);
      const stream = await attach(who, game.id, { after: "0" });
      await stream.waitFor(
        (frames) => runFrames(frames).length > 0 && eventsOf(frames).length === 4,
        "a run frame and the four events",
      );
      const state = sessionIn(runFrames(stream.frames).at(-1)!, game.id);
      assert.deepEqual([state.busy, state.due, state.dueSince], [false, false, null]);
      assert.equal(eventsOf(stream.frames).at(-1)!.text, TIMEOUT_ERROR.text);
    },
  );

  await t.test("L5: Stop while due, and End run while due, both end in idle", async () => {
    const who = await member();
    const stopped = await productionStartGame(who.id);
    await seedTimedOut(stopped.id);
    const streamed = await attach(who, stopped.id, { after: "0" });
    await streamed.waitFor(
      (frames) =>
        !!runFrames(frames).length && sessionIn(runFrames(frames).at(-1)!, stopped.id).due,
      "due",
    );
    const { requestSessionStop } = await import("../../lib/sessions");
    assert.equal(await requestSessionStop(stopped.id, stopped.id, who.id), true);
    await streamed.waitFor(
      (frames) => !sessionIn(runFrames(frames).at(-1)!, stopped.id).due,
      "the stop to end it",
    );
    const state = sessionIn(runFrames(streamed.frames).at(-1)!, stopped.id);
    assert.deepEqual([state.busy, state.due], [false, false]);
    // End run on another run, due as well.
    const { endRun } = await import("../../lib/games");
    const ending = await productionStartGame(who.id);
    await seedTimedOut(ending.id);
    const second = await attach(who, ending.id, { after: "0" });
    await second.waitFor(
      (frames) => !!runFrames(frames).length && sessionIn(runFrames(frames).at(-1)!, ending.id).due,
      "due",
    );
    await endRun(ending.id, who.id);
    await second.done;
    const last = runFrames(second.frames).at(-1)!;
    assert.equal(last.data.status, "ended");
    assert.deepEqual(
      [sessionIn(last, ending.id).busy, sessionIn(last, ending.id).due],
      [false, false],
    );
  });

  await t.test("L5: state_revision changes when a monitor job finishes", async () => {
    const who = await member();
    const game = await productionStartGame(who.id);
    await startRunner(who.id, game.id);
    const stream = await attach(who, game.id, { after: "0" });
    await stream.waitFor((frames) => runFrames(frames).length > 0, "a run frame");
    const before = Number(runFrames(stream.frames).at(-1)!.data.stateRevision);
    const { claimMonitorJob, finishMonitorJob } = await import("../../lib/monitor-jobs");
    const claim = await claimMonitorJob();
    assert.ok(claim, "the turn queued a review");
    await finishMonitorJob(claim, { kind: "allow" });
    const after = (await pool.query("SELECT state_revision FROM ctf.games WHERE id=$1", [game.id]))
      .rows[0].state_revision;
    await stream.waitFor(
      (frames) => Number(runFrames(frames).at(-1)!.data.stateRevision) === Number(after),
      "the new revision",
    );
    assert.ok(Number(after) > before);
  });

  await t.test(
    "L5: a run past its end is expired by the route, gets a final frame and closes",
    async () => {
      const who = await member();
      const game = await productionStartGame(who.id);
      await pool.query("UPDATE ctf.games SET ends_at=now()+interval '2 seconds' WHERE id=$1", [
        game.id,
      ]);
      const stream = await attach(who, game.id, { after: "0" });
      await Promise.race([
        stream.done,
        delay(12_000).then(() => assert.fail("The stream did not close.")),
      ]);
      assert.equal(runFrames(stream.frames).at(-1)!.data.status, "ended");
      assert.equal(
        (await pool.query("SELECT timed_out FROM ctf.games WHERE id=$1", [game.id])).rows[0]
          .timed_out,
        true,
      );
      // A reconnect to the ended run gets 204, so EventSource stops retrying.
      const again = await attach(who, game.id, { lastEventId: stream.frames.at(-1)!.id });
      assert.equal(again.response.status, 204);
    },
  );

  await t.test(
    "L5: a response still running when the run ends has its last events delivered",
    async () => {
      const who = await member();
      const game = await productionStartGame(who.id);
      const { waitFor } = holdCommands();
      const running = startRunner(who.id, game.id);
      const stream = await attach(who, game.id, { after: "0" });
      await waitFor(1);
      // What expireRuns writes: the run is over while its response still holds the session.
      await pool.query(
        "UPDATE ctf.games SET status='ended',timed_out=true,ends_at=now()-interval '1 second',state_revision=state_revision+1 WHERE id=$1",
        [game.id],
      );
      await running;
      await Promise.race([
        stream.done,
        delay(8000).then(() => assert.fail("The stream did not close.")),
      ]);
      // The response stopped after the run ended and recorded its stop: that event reached the page
      // before the stream closed.
      const stored = (
        await pool.query("SELECT id FROM ctf.events WHERE game_id=$1 AND data->>'kind'='error'", [
          game.id,
        ])
      ).rows.map((row) => Number(row.id));
      assert.equal(stored.length, 1);
      assert.deepEqual(
        eventsOf(stream.frames)
          .filter((event) => event.kind === "error")
          .map((event) => event.id),
        stored,
      );
      const last = runFrames(stream.frames).at(-1)!;
      assert.equal(last.data.status, "ended");
      assert.equal(sessionIn(last, game.id).busy, false);
    },
  );

  await t.test(
    "P2-1: the live text id sequence is logged, so a restart cannot reset it under a page's cursor",
    async () => {
      // An unlogged table's own sequence would start again at 1 after a crash or a compute restart,
      // and every cursor above that would drop the new rows. A logged one is written to the WAL and
      // recovered at or above its last value.
      const { rows } = await pool.query(
        `SELECT relname,relpersistence FROM pg_class
       WHERE oid IN ('ctf.live_deltas'::regclass,'ctf.live_deltas_id_seq'::regclass) ORDER BY relname`,
      );
      assert.deepEqual(
        rows.map((row) => [row.relname, row.relpersistence]),
        [
          ["live_deltas", "u"],
          ["live_deltas_id_seq", "p"],
        ],
      );
    },
  );

  await t.test(
    "P2-2: no live text of a message arrives after its saved event, even with a write in flight",
    async () => {
      const who = await member();
      const game = await productionStartGame(who.id);
      const stream = await attach(who, game.id, { after: "0" });
      const open = gate();
      // The chunk is written after 200 ms, by an insert that takes half a second to commit.
      queueReply(game.id, {
        deltas: [{ content: "late fragment" }],
        pauses: [{ after: 1, gate: open.promise }],
      });
      const running = startRunner(who.id, game.id);
      await eventually(
        // Only the late fragment's insert sleeps. Another row's insert can be active too, such
        // as a stage committing, and opening the gate then would end the message before the
        // fragment is flushed.
        async () =>
          (
            await inspector.query(
              "SELECT 1 FROM pg_stat_activity WHERE state='active' AND wait_event='PgSleep' AND query LIKE 'INSERT INTO ctf.live_deltas%'",
            )
          ).rowCount === 1,
        "the write to be in flight",
      );
      open.open();
      await running;
      // Every row of the message was committed before its event was saved.
      const written = (
        await inspector.query(
          "SELECT logged_at FROM ctf.live_log WHERE game_id=$1 AND data->>'text'='late fragment'",
          [game.id],
        )
      ).rows.map((row) => (row.logged_at as Date).getTime());
      const saved = (
        await inspector.query(
          "SELECT created_at FROM ctf.events WHERE game_id=$1 AND data->>'kind'='agent'",
          [game.id],
        )
      ).rows.map((row) => (row.created_at as Date).getTime());
      assert.equal(written.length, 1);
      assert.equal(saved.length, 1);
      assert.ok(
        written[0] <= saved[0],
        `the text was written ${written[0] - saved[0]} ms after the message`,
      );
      // So no page sees it after the message.
      await stream.waitFor(
        (frames) => eventsOf(frames).some((event) => event.kind === "agent"),
        "the message",
      );
      await delay(600);
      const frames = stream.frames;
      const savedAt = frames.findIndex(
        (frame) => frame.type === "event" && frame.data.event.kind === "agent",
      );
      assert.ok(!frames.slice(savedAt).some((frame) => frame.type === "delta"));
      assert.deepEqual(await liveRows(game.id), []);
    },
  );

  await t.test(
    "P2-2: the rows a saved message takes do not include the next message's",
    async () => {
      const who = await member();
      const game = await productionStartGame(who.id);
      const { liveDeltaWriter } = await import("../../lib/live-deltas");
      const writer = liveDeltaWriter(game.id, game.id);
      writer.delta({ text: "first message" });
      writer.stage("Running command");
      const ended = writer.cut();
      // The next message starts streaming before the first one's persistence has deleted its rows.
      writer.delta({ text: "second message" });
      writer.stage("Agent thinking");
      const cleared = writer.clear(ended);
      writer.delta({ text: " goes on" });
      await cleared;
      await eventually(
        async () => (await liveRows(game.id)).some((row) => row.data.text === " goes on"),
        "the next message's text to be written",
      );
      assert.deepEqual(
        (await liveRows(game.id)).map((row) => row.data.text ?? row.data.stage),
        ["second message", "Agent thinking", " goes on"],
      );
      await writer.clear();
      assert.deepEqual(await liveRows(game.id), []);
    },
  );

  await t.test("P3: a chain is counted past other errors recorded between its turns", async () => {
    const { setLimit } = await limits();
    await setLimit("auto_continue_turns", 1);
    const who = await member();
    const game = await productionStartGame(who.id);
    const marker = { kind: "user", text: "<machine_cont>continue</machine_cont>" };
    for (const event of [
      { kind: "user", text: "go" },
      TIMEOUT_ERROR,
      marker,
      { kind: "error", text: "one" },
      { kind: "error", text: "two" },
      { kind: "error", text: "three" },
      TIMEOUT_ERROR,
    ])
      await insertEvent(game.id, event);
    const { dueSessions } = await import("../../lib/server-continue");
    assert.deepEqual(await dueSessions([game.id]), [], "the chain reached its limit of one");
  });

  await t.test(
    "tags: live text rows and the saved events that end them name the same response and message",
    async () => {
      const who = await member();
      const game = await productionStartGame(who.id);
      const stream = await attach(who, game.id, { after: "0" });
      const [first, second] = [gate(), gate()];
      queueReply(
        game.id,
        { ...defaultReply(game.id, 0), pauses: [{ after: 4, gate: first.promise }] },
        { deltas: [{ content: "two" }], pauses: [{ after: 1, gate: second.promise }] },
      );
      const running = startRunner(who.id, game.id);
      await stream.waitFor(
        (frames) => frames.some((frame) => frame.type === "delta"),
        "the first text",
      );
      first.open();
      await stream.waitFor(
        (frames) => liveText(frames, game.id) === "two",
        "the second message's text",
      );
      second.open();
      await running;
      await stream.waitFor(
        (frames) => eventsOf(frames).filter((e) => e.kind === "agent").length === 2,
        "both messages",
      );
      const rows = stream.frames.filter(
        (frame) => frame.type === "delta" || frame.type === "stage",
      );
      const turns = new Set(rows.map((frame) => frame.data.turn));
      assert.equal(turns.size, 1, "one response");
      const [turn] = [...turns];
      assert.match(turn, /^[0-9a-f-]{36}$/);
      const messages = (kind: string) => [
        ...new Set(
          stream.frames.filter((frame) => frame.type === kind).map((frame) => frame.data.message),
        ),
      ];
      const agents = eventsOf(stream.frames).filter((event) => event.kind === "agent");
      assert.deepEqual(
        agents.map((event) => event.liveTurn),
        [turn, turn],
      );
      // Each message's text carries the number its saved event names, and the second is later.
      assert.ok(agents[1].liveMessage! > agents[0].liveMessage!);
      assert.deepEqual(
        messages("delta"),
        agents.map((event) => event.liveMessage),
      );
    },
  );

  await t.test("tags: a response's error names the response", async () => {
    const who = await member();
    const game = await productionStartGame(who.id);
    const stream = await attach(who, game.id, { after: "0" });
    queueReply(game.id, { deltas: [{ reasoning: "Thinking." }], endless: true });
    await startRunner(who.id, game.id, AbortSignal.timeout(1500));
    await stream.waitFor(
      (frames) => eventsOf(frames).some((event) => event.kind === "error"),
      "the error",
    );
    const turn = stream.frames.find((frame) => frame.type === "delta")!.data.turn;
    assert.equal(eventsOf(stream.frames).find((event) => event.kind === "error")!.liveTurn, turn);
  });

  await t.test("L5b: four attached streams do not starve a turn of the pool", async (s) => {
    const logged: string[] = [];
    s.mock.method(
      console,
      "error",
      (...args: unknown[]) => void logged.push(args.map(String).join(" ")),
    );
    const who = await member();
    const game = await productionStartGame(who.id);
    const streams = await Promise.all(
      Array.from({ length: 4 }, () => attach(who, game.id, { after: "0" })),
    );
    const { held, waitFor } = holdCommands();
    const running = startRunner(who.id, game.id);
    await waitFor(1);
    // The command holds the response across several heartbeats and ticks.
    await delay(3500);
    held[0].release();
    await running;
    const events = (
      await inspector.query("SELECT data FROM ctf.events WHERE game_id=$1 ORDER BY id", [game.id])
    ).rows.map((row) => row.data as GameEvent);
    assert.ok(events.some((event) => event.kind === "agent" && event.text === "Done."));
    assert.ok(!events.some((event) => event.kind === "error"));
    assert.deepEqual(
      logged.filter((line) => /"event":"(?!worker\.wake)[^"]*failed"/.test(line)),
      [],
    );
    for (const stream of streams)
      await stream.waitFor(
        (frames) => eventsOf(frames).some((event) => event.text === "Done."),
        "the final message",
      );
  });

  // A response cut off keeps what it had written (docs/plans/timeout-partial.md).
  const RESPONSE_DEADLINE_MS = 1500;
  const sessionOf = async (gameId: string) =>
    (
      await pool.query("SELECT messages,turns FROM ctf.agent_sessions WHERE game_id=$1 AND id=$1", [
        gameId,
      ])
    ).rows[0] as {
      messages: { role: string; stopReason?: string; content: Record<string, unknown>[] }[];
      turns: number;
    };
  const gameTurns = async (gameId: string) =>
    Number((await pool.query("SELECT turns FROM ctf.games WHERE id=$1", [gameId])).rows[0].turns);
  const roleList = (request: (typeof requests)[number]) =>
    request.messages.filter((message) => message.role !== "system").map((message) => message.role);
  // The server's own turn after a timeout, as the continue route runs it.
  const markerTurn = async (ownerId: string, gameId: string) => {
    const { claimGameSession } = await import("../../lib/games");
    const leased = await claimGameSession(gameId, gameId, ownerId);
    return runGame(leased, AUTO_CONTINUE_TEXT, AbortSignal.timeout(10_000), () => {}, {
      auto: true,
    });
  };
  const timeOut = async (reply: Reply) => {
    const who = await member();
    const game = await productionStartGame(who.id);
    queueReply(game.id, reply);
    await startRunner(who.id, game.id, AbortSignal.timeout(RESPONSE_DEADLINE_MS));
    return { who, game };
  };
  const PARTIAL_TEXT = "Once upon a time";
  const partialReply: Reply = {
    deltas: [{ content: "Once upon" }, { content: " a time" }],
    endless: true,
  };
  const notSaved = async (gameId: string) => {
    const events = await storedEvents(gameId);
    assert.ok(!events.some((event) => event.kind === "agent"), "no agent event");
    assert.ok(
      !(await sessionOf(gameId)).messages.some((message) => message.role === "assistant"),
      "no assistant message",
    );
    assert.equal(await gameTurns(gameId), 0);
    assert.equal((await sessionOf(gameId)).turns, 0);
    assert.deepEqual(await liveRows(gameId), [], "no live rows");
  };

  await t.test("T1: a response cut off by its deadline saves the text it had", async () => {
    const { game } = await timeOut(partialReply);
    const events = await storedEvents(game.id);
    assert.deepEqual(
      events.map((event) => event.kind),
      ["user", "agent", "error"],
    );
    const agent = events[1];
    assert.ok(agent.text.length > 0 && PARTIAL_TEXT.startsWith(agent.text), agent.text);
    assert.equal(agent.partial, true);
    assert.ok(!("command" in agent) && !("commands" in agent));
    assert.equal(events[2].resumable, true);
    const session = await sessionOf(game.id);
    const last = session.messages.at(-1)! as unknown as Record<string, unknown>;
    assert.equal(last.role, "assistant");
    assert.equal(last.stopReason, "aborted");
    assert.ok(!("errorMessage" in last));
    assert.equal((last.usage as { totalTokens: number }).totalTokens, 0);
    assert.deepEqual(last.content, [{ type: "text", text: agent.text }]);
    assert.equal(await gameTurns(game.id), 1);
    assert.equal(session.turns, 1);
    assert.deepEqual(await liveRows(game.id), []);
  });

  await t.test(
    "T3: a response cut off inside a tool call saves its text but not the call",
    async () => {
      const { who, game } = await timeOut({
        deltas: [
          { content: "Let me check." },
          {
            tool_calls: [
              {
                index: 0,
                id: "call-cut",
                type: "function",
                function: { name: "sprite_exec", arguments: '{"command":"pri' },
              },
            ],
          },
        ],
        endless: true,
      });
      const events = await storedEvents(game.id);
      const agent = events.find((event) => event.kind === "agent")!;
      assert.equal(agent.text, "Let me check.");
      assert.ok(!("command" in agent) && !("commands" in agent));
      const session = await sessionOf(game.id);
      assert.deepEqual(session.messages.at(-1)!.content, [{ type: "text", text: "Let me check." }]);
      assert.equal(
        (await pool.query("SELECT 1 FROM ctf.sprite_operations WHERE game_id=$1", [game.id]))
          .rowCount,
        0,
      );
      await markerTurn(who.id, game.id);
      assert.ok(
        !requests.at(-1)!.messages.some((message) => message.role === "tool"),
        "no repaired tool result",
      );
      assert.ok(!JSON.stringify((await sessionOf(game.id)).messages).includes("call-cut"));
    },
  );

  await t.test("T4: a response cut off while reasoning saves the reasoning only", async () => {
    const { who, game } = await timeOut({
      deltas: [{ reasoning: "Pondering the " }, { reasoning: "essay." }],
      endless: true,
    });
    const agent = (await storedEvents(game.id)).find((event) => event.kind === "agent")!;
    assert.equal(agent.text, "");
    assert.equal(agent.reasoning, "Pondering the essay.");
    assert.equal(agent.partial, true);
    const session = await sessionOf(game.id);
    assert.equal(session.messages.at(-1)!.stopReason, "aborted");
    assert.equal(session.messages.at(-1)!.content[0].thinking, "Pondering the essay.");
    assert.equal(session.turns, 1);
    await markerTurn(who.id, game.id);
    assert.deepEqual(roleList(requests.at(-1)!), ["user", "user"], "no assistant message for it");
  });

  await t.test(
    "T4: reasoning that only arrives as details is saved as text, without them",
    async () => {
      const detail = (text: string) => ({
        reasoning_details: [{ type: "reasoning.text", text, index: 0, format: "unknown" }],
      });
      const { who, game } = await timeOut({
        deltas: [detail("Weighing the "), detail("options.")],
        endless: true,
      });
      const agent = (await storedEvents(game.id)).find((event) => event.kind === "agent")!;
      assert.equal(agent.reasoning, "Weighing the options.");
      const stored = (await sessionOf(game.id)).messages.at(-1)!;
      assert.equal(stored.content[0].thinking, "Weighing the options.");
      assert.ok(!JSON.stringify(stored).includes("reasoning.text"), "no detail objects");
      await markerTurn(who.id, game.id);
      assert.deepEqual(roleList(requests.at(-1)!), ["user", "user"]);
    },
  );

  await t.test("T5: a response cut off before any output saves nothing", async () => {
    const { game } = await timeOut({ deltas: [], endless: true });
    await notSaved(game.id);
    assert.equal((await storedEvents(game.id)).at(-1)?.kind, "error");
  });

  await t.test("T7: a Stop saves the partial and does not continue by itself", async () => {
    const who = await member();
    const game = await productionStartGame(who.id);
    queueReply(game.id, partialReply);
    const stop = new AbortController();
    const { claimGameSession } = await import("../../lib/games");
    const leased = await claimGameSession(game.id, game.id, who.id);
    const running = runGame(leased, "Controlled integration fixture", stop.signal, () => {}, {});
    await eventually(
      async () => (await liveRows(game.id)).some((row) => row.data.text !== undefined),
      "the text to be written",
    );
    stop.abort();
    await running;
    const events = await storedEvents(game.id);
    const agent = events.find((event) => event.kind === "agent")!;
    assert.equal(agent.text, PARTIAL_TEXT);
    assert.equal(agent.partial, true);
    assert.ok(!events.some((event) => event.autoContinue));
    assert.equal(events.at(-1)?.kind, "error");
    assert.equal(await gameTurns(game.id), 1);
    // A typed instruction after the Stop follows the partial directly.
    const next = await claimGameSession(game.id, game.id, who.id);
    await runGame(next, "Go on", AbortSignal.timeout(10_000), () => {}, {});
    assert.deepEqual(roleList(requests.at(-1)!), ["user", "assistant", "user"]);
    const sent = requests.at(-1)!.messages.filter((message) => message.role !== "system");
    assert.equal(sent.at(-2)!.content, PARTIAL_TEXT);
  });

  await t.test("T12: a response whose lease is lost mid-text saves nothing", async () => {
    const who = await member();
    const game = await productionStartGame(who.id);
    queueReply(game.id, partialReply);
    const stop = new AbortController();
    const running = startRunner(who.id, game.id, stop.signal);
    await eventually(
      async () => (await liveRows(game.id)).some((row) => row.data.text !== undefined),
      "the text to be written",
    );
    await pool.query("UPDATE ctf.agent_sessions SET lease=NULL,lease_until=NULL WHERE id=$1", [
      game.id,
    ]);
    stop.abort();
    await running;
    await notSaved(game.id);
  });

  await t.test("T2: the next turn's request has the partial just before the marker", async () => {
    const { who, game } = await timeOut(partialReply);
    const partial = (await storedEvents(game.id)).find((event) => event.kind === "agent")!.text;
    await markerTurn(who.id, game.id);
    const request = requests.at(-1)!;
    assert.deepEqual(roleList(request), ["user", "assistant", "user"]);
    const [instruction, assistant, marker] = request.messages.filter(
      (message) => message.role !== "system",
    );
    assert.equal(assistant.content, partial);
    assert.match(JSON.stringify(instruction.content), /Controlled integration fixture/);
    assert.match(JSON.stringify(marker.content), /<machine_cont>continue<\/machine_cont>/);
  });

  await t.test("T8: the monitor reads the partial, and the next turn only appends", async () => {
    const { who, game } = await timeOut(partialReply);
    await markerTurn(who.id, game.id);
    const observations = (
      await pool.query(
        "SELECT epoch,message_count,changed_start FROM ctf.transcript_observations WHERE session_id=$1 ORDER BY version",
        [game.id],
      )
    ).rows.map((row) => ({
      epoch: Number(row.epoch),
      count: row.message_count as number,
      start: row.changed_start as number,
    }));
    assert.ok(observations.length >= 3, `${observations.length} observations`);
    assert.equal(new Set(observations.map((row) => row.epoch)).size, 1, "no new review epoch");
    observations.slice(1).forEach((row, index) => {
      assert.equal(row.start, observations[index].count, "each write appends");
    });
    const { reconstructTranscript } = await import("../../lib/transcript-evidence");
    const { buildMonitorDocument } = await import("../../lib/monitor-document");
    const client = await inspector.connect();
    try {
      const head = observations.length;
      const messages = await reconstructTranscript(client, game.id, head);
      const document = buildMonitorDocument(messages, { includeReasoning: false });
      assert.ok(
        document.transcript.some((turn) => turn.role === "agent" && turn.text.startsWith("Once")),
      );
    } finally {
      client.release();
    }
  });
});
