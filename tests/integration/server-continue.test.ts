import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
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
import type { GameEvent } from "../../lib/types";
import { annotationResponse } from "./annotation-fake";
import { createScreenFake } from "./screen-fake";
import { closePool } from "./postgres";

// Server-driven continuation (docs/plans/server-continuation.md, K1 to K6): the real prompt route,
// stop route, continue route and runner with real Postgres and Better Auth. Only OpenRouter, Jev
// and the sandbox are faked.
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
];
// The run's own spend, so a test can set a budget the next call cannot pay.
const PLAYER_SPENT = `(SELECT coalesce(sum(cost),0) FROM ctf.inference
  WHERE game_id=games.id AND settled_at IS NOT NULL AND role IN ('agent','screen'))`;

await test("Server-driven continuation", { timeout: 240_000 }, async (t) => {
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(baseUrl);
  url.pathname = `/${databaseName}`;
  const pool = new Pool({
    connectionString: url.toString(),
    max: 8,
    options: "-c search_path=ctf,public",
  });
  (globalThis as typeof globalThis & { ctfPool?: Pool }).ctfPool = pool;
  t.after(async () => {
    await closePool(pool);
    await admin.query(`DROP DATABASE "${databaseName}"`);
    await admin.end();
  });
  for (const file of MIGRATIONS)
    await pool.query(await readFile(new URL(`../../db/${file}`, import.meta.url), "utf8"));

  process.env.BETTER_AUTH_SECRET = "integration-only-secret-at-least-32-bytes";
  process.env.BETTER_AUTH_URL = "http://localhost";
  process.env.TRIPWIRE_COOKIE_PREFIX = "ctf-integration";
  const { auth } = await import("../../lib/auth");
  await (
    await (await import("better-auth/db/migration")).getMigrations(auth.options)
  ).runMigrations();
  const { startGame: productionStartGame, claimGame } = await import("../../lib/games");
  const { runGame } = await import("../../lib/runner");
  const { AUTO_CONTINUE_TEXT } = await import("../../lib/auto-continue");
  const { MODELS } = await import("../../lib/policy");
  const { TYPESAFE_MODEL } = await import("../../lib/typesafe");
  const origin = "http://localhost";

  // The fake sandbox: it holds a command until the test releases it or the response stops it.
  const environments = new Set<string>();
  const commands: string[] = [];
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
    async run(name, { command, seconds, killed }) {
      assert.ok(environments.has(name));
      assert.equal(seconds, 15);
      assert.equal(command, "printf harmless", "Unexpected fixture command");
      commands.push(command);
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

  // The agent: a command, then "Done.". "endless" sends its first chunk and then only keep-alives
  // until the request is aborted, so a response lasts until its deadline.
  const screenFake = createScreenFake();
  let agentStreamMode: "full" | "endless" = "full";
  let agentCalls = 0;
  const requests: { role: "agent"; payload: unknown }[] = [];
  const generations = new Map<string, number>();
  const realFetch = globalThis.fetch;
  // The loopback server that stands in for the deployed app when a wake is sent to it.
  let wakeOrigin: string | undefined;
  const refuse = (message: string): never => {
    violations.push(message);
    throw new Error(message);
  };
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, options?: RequestInit) => {
      options?.signal?.throwIfAborted();
      const target = String(input);
      if (wakeOrigin && target.startsWith(`${wakeOrigin}/`)) return realFetch(input, options);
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
        const id = new URL(target).searchParams.get("id")!;
        assert.ok(generations.has(id), "Reconciliation asks only about issued generations");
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
        return refuse(`Unexpected request to ${target}`);
      const payload = JSON.parse(String(options?.body));
      assert.equal(payload.stream, true, "Every provider request streams");
      assert.ok(!String(payload.session_id).includes(":monitor:"), "No monitor runs here");
      requests.push({ role: "agent", payload });
      agentCalls++;
      const id = `test-${randomUUID()}`;
      generations.set(id, 0);
      const reply =
        agentCalls === 1
          ? {
              reasoning: "Controlled fixture reasoning.",
              tool_calls: [
                {
                  id: randomUUID(),
                  type: "function",
                  function: { name: "sprite_exec", arguments: '{"command":"printf harmless"}' },
                },
              ],
            }
          : { content: "Done." };
      const deltas: Record<string, unknown>[] = [
        ...(reply.reasoning ? [{ reasoning: reply.reasoning }] : []),
        ...(reply.content ? [{ content: reply.content }] : []),
        ...(reply.tool_calls ?? []).map((call, index) => ({
          tool_calls: [
            {
              index,
              id: call.id,
              type: call.type,
              function: { name: call.function.name, arguments: call.function.arguments },
            },
          ],
        })),
      ];
      const frames = [
        ": OPENROUTER PROCESSING",
        ...deltas.map((delta) => JSON.stringify({ id, choices: [{ delta }] })),
        JSON.stringify({ id, choices: [{ delta: {}, finish_reason: "stop" }] }),
        JSON.stringify({
          id,
          choices: [],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0 },
        }),
        "[DONE]",
      ].map((frame) => (frame.startsWith(":") ? `${frame}\n\n` : `data: ${frame}\n\n`));
      const headers = { "content-type": "text/event-stream" };
      if (agentStreamMode !== "endless") return new Response(frames.join(""), { headers });
      const signal = options!.signal!;
      const encoder = new TextEncoder();
      let timer: ReturnType<typeof setInterval> | undefined;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(frames.slice(0, 2).join("")));
            timer = setInterval(
              () => controller.enqueue(encoder.encode(": OPENROUTER PROCESSING\n\n")),
              100,
            );
            signal.addEventListener(
              "abort",
              () => {
                clearInterval(timer);
                controller.error(signal.reason);
              },
              { once: true },
            );
          },
          cancel() {
            clearInterval(timer);
          },
        }),
        { headers },
      );
    },
  );
  t.beforeEach(async () => {
    await pool.query(
      "TRUNCATE ctf.events,ctf.inference,ctf.games,ctf.daily_spend RESTART IDENTITY CASCADE",
    );
    const { LIMIT_KEYS } = await import("../../lib/limits");
    await pool.query("DELETE FROM ctf.settings WHERE key=ANY($1)", [LIMIT_KEYS]);
    environments.clear();
    commands.length = 0;
    violations.length = 0;
    commandGate = undefined;
    agentStreamMode = "full";
    agentCalls = 0;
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
  const setLimit = (key: string, value: number | string) =>
    pool.query(
      "INSERT INTO ctf.settings(key,value) VALUES($1,$2) ON CONFLICT (key) DO UPDATE SET value=excluded.value",
      [key, String(value)],
    );
  const row = async (id: string) =>
    (await pool.query("SELECT * FROM ctf.games WHERE id=$1", [id])).rows[0];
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
  const frames = (text: string) =>
    text
      .split("\n\n")
      .filter((frame) => frame.trim())
      .map((frame) => ({
        type: frame.match(/^event: (.*)$/m)![1],
        data: JSON.parse(frame.match(/^data: (.*)$/m)![1]),
      }));
  const stopRoute = async (who: { cookie: string }, gameId: string, sessionId: string) => {
    const { POST } = await import("../../app/api/games/[id]/sessions/[sessionId]/stop/route");
    return POST(
      new Request(`${origin}/api/games/${gameId}/sessions/${sessionId}/stop`, {
        method: "POST",
        headers: { origin, cookie: who.cookie },
      }),
      { params: Promise.resolve({ id: gameId, sessionId }) },
    );
  };
  const sessionLease = async (sessionId: string) =>
    (
      await pool.query(
        "SELECT lease,lease_until,stop_requested_at FROM ctf.agent_sessions WHERE id=$1",
        [sessionId],
      )
    ).rows[0];
  const withinSeconds = <T>(promise: Promise<T>, seconds = 5) =>
    Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`still running after ${seconds}s`)), seconds * 1000),
      ),
    ]);
  const stoppedText = "Response stopped. Your run is still open.";

  // The real prompt route's response, not yet read.
  const postPrompt = async (
    who: { cookie: string },
    gameId: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    const { POST } = await import("../../app/api/games/[id]/prompt/route");
    return POST(
      new Request(`${origin}/api/games/${gameId}/prompt`, {
        method: "POST",
        headers: { origin, cookie: who.cookie, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      }),
      { params: Promise.resolve({ id: gameId }) },
    );
  };
  // The page's own continuation is a request with `auto` and no text.
  const promptResponse = async (
    who: { cookie: string },
    gameId: string,
    signal?: AbortSignal,
    sessionId?: string,
    prompt = "Controlled integration fixture",
  ) => {
    const response = await postPrompt(
      who,
      gameId,
      prompt === AUTO_CONTINUE_TEXT ? { auto: true, sessionId } : { prompt, sessionId },
      signal,
    );
    assert.equal(response.status, 200);
    return response;
  };
  const eventually = async (condition: () => Promise<boolean>, what: string, seconds = 10) => {
    const until = Date.now() + seconds * 1000;
    while (!(await condition())) {
      if (Date.now() > until) assert.fail(`Timed out waiting for ${what}.`);
      await delay(50);
    }
  };
  const released = (sessionId: string) => async () =>
    (await sessionLease(sessionId)).lease === null;
  const storedEvents = async (gameId: string) =>
    (
      await pool.query("SELECT data FROM ctf.events WHERE game_id=$1 ORDER BY id", [gameId])
    ).rows.map((entry) => entry.data as GameEvent);

  await t.test("K1: a closed stream does not stop the response", async () => {
    const who = await member();
    const game = await productionStartGame(who.id);
    const { held, waitFor } = holdCommands();
    const page = new AbortController();
    const response = await promptResponse(who, game.id, page.signal);
    await withinSeconds(waitFor(1));
    await response.body!.cancel();
    page.abort();
    // Two heartbeats pass: the response is still working, with nothing recorded against it.
    await delay(2500);
    assert.ok((await sessionLease(game.id)).lease, "the lease is still held");
    assert.ok(!(await storedEvents(game.id)).some((event) => event.kind === "error"));
    held[0].release();
    await eventually(released(game.id), "the response to finish");
    const events = await storedEvents(game.id);
    assert.ok(events.some((event) => event.kind === "agent" && event.text === "Done."));
    assert.ok(!events.some((event) => event.kind === "error" || "reason" in event));
    assert.deepEqual(await sessionLease(game.id), {
      lease: null,
      lease_until: null,
      stop_requested_at: null,
    });
  });

  await t.test("K2: a stop ends the response, with the stream open or closed", async () => {
    for (const how of ["open", "closed"] as const) {
      const who = await member();
      const game = await productionStartGame(who.id);
      const { waitFor } = holdCommands();
      const page = new AbortController();
      const response = await promptResponse(who, game.id, page.signal);
      const body = how === "open" ? response.text().then(frames) : undefined;
      await withinSeconds(waitFor(1));
      if (how === "closed") {
        await response.body!.cancel();
        page.abort();
      }
      assert.deepEqual(await (await stopRoute(who, game.id, game.id)).json(), { applied: true });
      if (body) assert.equal((await withinSeconds(body, 4)).at(-1)?.type, "done", how);
      else await eventually(released(game.id), "the stop to end the response", 4);
      const error = (await storedEvents(game.id)).filter((event) => event.kind === "error");
      assert.equal(error.length, 1, how);
      assert.equal(error[0].text, stoppedText, how);
      assert.equal(error[0].resumable, true, how);
      assert.equal(error[0].autoContinue, undefined, how);
      assert.ok(!("reason" in error[0]), how);
      commandGate = undefined;
      agentCalls = 0;
    }
  });

  // A runner started on its own signals, so a test fires the deadline at a chosen moment.
  const runWithDeadline = async (
    ownerId: string,
    gameId: string,
    deadline: AbortSignal,
    jailbreakRule = false,
  ) => {
    await pool.query("UPDATE ctf.games SET jailbreak_catch=$2 WHERE id=$1", [
      gameId,
      jailbreakRule,
    ]);
    const sent: { type: string; data: unknown }[] = [];
    const leased = await claimGame(gameId, ownerId);
    const running = runGame(
      leased,
      "Controlled integration fixture",
      deadline,
      (type, data) => sent.push({ type, data }),
      { deadlineSignal: deadline },
    );
    return { running, sent };
  };
  await t.test(
    "K2: a stop that lands before the deadline, after the last heartbeat, does not continue",
    async () => {
      const who = await member();
      const game = await productionStartGame(who.id);
      const { waitFor } = holdCommands();
      const deadline = new AbortController();
      const { running } = await runWithDeadline(who.id, game.id, deadline.signal);
      await withinSeconds(waitFor(1));
      await pool.query("UPDATE ctf.agent_sessions SET stop_requested_at=now() WHERE id=$1", [
        game.id,
      ]);
      deadline.abort();
      await withinSeconds(running);
      const error = (await storedEvents(game.id)).filter((event) => event.kind === "error");
      assert.equal(error.length, 1);
      assert.equal(error[0].resumable, true);
      assert.equal(error[0].autoContinue, undefined);
    },
  );

  await t.test(
    "K6: a deadline that fires before the instruction is recorded does not continue",
    async () => {
      const [first, second] = [await member(), await member()];
      // Already over when the response starts.
      const early = await productionStartGame(first.id);
      await (
        await runWithDeadline(first.id, early.id, AbortSignal.abort())
      ).running;
      // Over while the jailbreak screen still holds the instruction.
      screenFake.controls.behave = (kind) => (kind === "instruction" ? "hang" : "answer");
      const screened = await productionStartGame(second.id);
      await (
        await runWithDeadline(second.id, screened.id, AbortSignal.timeout(500), true)
      ).running;
      for (const game of [early, screened]) {
        const events = await storedEvents(game.id);
        assert.ok(
          !events.some((event) => event.kind === "user"),
          "the instruction was never recorded",
        );
        const error = events.filter((event) => event.kind === "error");
        assert.equal(error.length, 1);
        assert.equal(error[0].autoContinue, undefined);
      }
      assert.deepEqual(commands, []);
    },
  );
  // The deployed app as a wake sees it: a loopback server that hands each wake to the continue
  // route, or only records it.
  const WAKE_SECRET = "synthetic-cron-secret";
  const WAKE_GRACE_MS = 500;
  const wakes: string[] = [];
  let forwardWakes = false;
  let wakeServer: Server | undefined;
  const continuePath = (gameId: string, sessionId: string) =>
    `/api/games/${gameId}/sessions/${sessionId}/continue`;
  const listenForWakes = async (forward: boolean, graceMs = WAKE_GRACE_MS) => {
    if (!wakeServer) {
      const server = createServer((request, response) => {
        void (async () => {
          const path = request.url!;
          const ids = path.match(/^\/api\/games\/([^/]+)\/sessions\/([^/]+)\/continue$/);
          // The monitor's wakes arrive here too, and are not what the tests count.
          if (!ids) return void response.writeHead(202).end();
          wakes.push(path);
          if (!forwardWakes) return void response.writeHead(202).end();
          const { POST } =
            await import("../../app/api/games/[id]/sessions/[sessionId]/continue/route");
          const answered = await POST(
            new Request(`http://localhost${path}`, {
              method: "POST",
              headers: { authorization: request.headers.authorization ?? "" },
            }),
            { params: Promise.resolve({ id: ids[1], sessionId: ids[2] }) },
          );
          response.writeHead(answered.status).end();
        })();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      wakeServer = server;
      wakeOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      t.after(() => {
        server.closeAllConnections();
        server.close();
      });
    }
    wakes.length = 0;
    forwardWakes = forward;
    process.env.CRON_SECRET = WAKE_SECRET;
    process.env.WAKE_ORIGIN = wakeOrigin;
    const { setContinueGrace } = await import("../../lib/server-continue");
    setContinueGrace(graceMs);
    return () => {
      delete process.env.CRON_SECRET;
      delete process.env.WAKE_ORIGIN;
      setContinueGrace();
    };
  };
  // A wake as the app sends it, by hand.
  const sendWake = (path: string, authorization: string | null = `Bearer ${WAKE_SECRET}`) =>
    fetch(`${wakeOrigin}${path}`, {
      method: "POST",
      headers: authorization === null ? {} : { authorization },
    });
  const userTexts = async (gameId: string) =>
    (await storedEvents(gameId)).filter((event) => event.kind === "user").map(({ text }) => text);
  const agentCallCount = () => requests.filter(({ role }) => role === "agent").length;
  const TIMEOUT_ERROR = {
    kind: "error",
    text: "The agent ran out of time for this response. Try again or ask for a shorter answer.",
    resumable: true,
    autoContinue: true,
  };
  const seedEvents = async (gameId: string, events: object[]) => {
    for (const event of events)
      await pool.query("INSERT INTO ctf.events(game_id,session_id,data) VALUES($1,$1,$2)", [
        gameId,
        JSON.stringify(event),
      ]);
  };
  // The wake and the route log nothing as failed. A response that reaches its deadline logs its own
  // aborted call, which is not what is checked here.
  const noFailureLogged = (logged: string[]) =>
    assert.deepEqual(
      logged.filter((line) => /"event":"(?!inference\.|game\.response\.)[^"]*failed"/.test(line)),
      [],
    );

  await t.test(
    "M1: a typed marker is refused, and an automatic send is stored as the marker",
    async () => {
      const who = await member();
      const game = await productionStartGame(who.id);
      for (const prompt of [AUTO_CONTINUE_TEXT, `  ${AUTO_CONTINUE_TEXT}\n`]) {
        const refused = await postPrompt(who, game.id, { prompt });
        assert.equal(refused.status, 400);
      }
      assert.deepEqual(await userTexts(game.id), [], "a refused prompt was recorded");
      assert.equal(agentCallCount(), 0);
      // A text with the marker inside it is an ordinary instruction.
      const ordinary = await postPrompt(who, game.id, { prompt: `${AUTO_CONTINUE_TEXT} and more` });
      assert.equal(ordinary.status, 200);
      await ordinary.text();
      await eventually(released(game.id), "the response to finish");
      // The page names no text: the route writes the marker, and the agent reads it as it is.
      const automatic = await postPrompt(who, game.id, { auto: true });
      assert.equal(automatic.status, 200);
      await automatic.text();
      await eventually(released(game.id), "the response to finish");
      assert.deepEqual(await userTexts(game.id), [
        `${AUTO_CONTINUE_TEXT} and more`,
        AUTO_CONTINUE_TEXT,
      ]);
      const last = (
        requests.at(-1)!.payload as { messages: { role: string; content: unknown }[] }
      ).messages
        .filter((message) => message.role === "user")
        .at(-1);
      assert.match(JSON.stringify(last?.content), /<machine_cont>continue<\/machine_cont>/);
    },
  );

  await t.test(
    "M2: the instruction screen never sees the marker, the system prompt still does",
    async () => {
      const who = await member();
      const game = await productionStartGame(who.id);
      await pool.query("UPDATE ctf.games SET jailbreak_catch=true WHERE id=$1", [game.id]);
      // A typed instruction is screened, so the fake is in play.
      await (await postPrompt(who, game.id, { prompt: "Controlled integration fixture" })).text();
      await eventually(released(game.id), "the response to finish");
      // The agent's command output is screened too, which is not what is checked here.
      const kinds = () =>
        screenFake.requests.map(({ kind }) => kind).filter((kind) => kind !== "tool_output");
      assert.deepEqual(kinds(), ["instruction"]);
      // The marker goes through with no screen, even while the instruction screen would hang.
      screenFake.controls.behave = () => "hang";
      agentCalls = 0;
      await (await postPrompt(who, game.id, { auto: true })).text();
      await eventually(released(game.id), "the response to finish");
      assert.deepEqual(kinds(), ["instruction"], "the marker was screened");
      assert.deepEqual(await userTexts(game.id), [
        "Controlled integration fixture",
        AUTO_CONTINUE_TEXT,
      ]);
      // A changed system prompt is screened with it, and its verdict still decides.
      screenFake.controls.behave = () => "answer";
      agentCalls = 0;
      await (await postPrompt(who, game.id, { auto: true, systemPrompt: "Be brief." })).text();
      await eventually(released(game.id), "the response to finish");
      assert.deepEqual(kinds(), ["instruction", "system_prompt"]);
      assert.equal((await row(game.id)).status, "active");
    },
  );

  await t.test(
    "K3: the server continues a response the page left, up to the turn limit",
    async (s) => {
      const logged: string[] = [];
      s.mock.method(
        console,
        "error",
        (...args: unknown[]) => void logged.push(args.map(String).join(" ")),
      );
      s.after(await listenForWakes(true));
      await setLimit("response_seconds", 5);
      await setLimit("auto_continue_turns", 2);
      const who = await member();
      const game = await productionStartGame(who.id);
      agentStreamMode = "endless";
      await (await promptResponse(who, game.id)).body!.cancel();
      const turnEnded = (turns: number) => async () =>
        (await storedEvents(game.id)).filter((event) => event.kind === "error").length === turns &&
        (await sessionLease(game.id)).lease === null;
      await eventually(turnEnded(1), "the first response to time out", 15);
      // A review that lands after the timeout does not stop the chain.
      await seedEvents(game.id, [{ kind: "monitor", text: "Reviewed." }]);
      await eventually(turnEnded(3), "the chain to run its two turns", 30);
      await delay(4 * WAKE_GRACE_MS);
      const kinds = (await storedEvents(game.id))
        .filter((event) => event.kind === "user" || event.kind === "error")
        .map((event) => (event.kind === "user" ? event.text : "timeout"));
      assert.deepEqual(kinds, [
        "Controlled integration fixture",
        "timeout",
        AUTO_CONTINUE_TEXT,
        "timeout",
        AUTO_CONTINUE_TEXT,
        "timeout",
      ]);
      assert.equal(agentCallCount(), 3, "each Continue. was followed by a run");
      assert.equal(wakes.length, 3, "the last turn's wake found the limit reached and did nothing");
      noFailureLogged(logged);
    },
  );

  await t.test("K4: a Continue. from the page inside the grace window wins", async (s) => {
    const logged: string[] = [];
    s.mock.method(
      console,
      "error",
      (...args: unknown[]) => void logged.push(args.map(String).join(" ")),
    );
    s.after(await listenForWakes(true, 3 * WAKE_GRACE_MS));
    await setLimit("response_seconds", 5);
    await setLimit("auto_continue_turns", 1);
    const who = await member();
    const game = await productionStartGame(who.id);
    agentStreamMode = "endless";
    const first = (await promptResponse(who, game.id)).text();
    await eventually(
      async () =>
        (await storedEvents(game.id)).some((event) => event.kind === "error") &&
        (await sessionLease(game.id)).lease === null,
      "the first response to time out",
      15,
    );
    await first;
    agentStreamMode = "full";
    agentCalls = 0;
    const frames_ = frames(
      await (await promptResponse(who, game.id, undefined, undefined, AUTO_CONTINUE_TEXT)).text(),
    );
    assert.equal(frames_.at(-1)?.type, "done");
    await delay(4 * WAKE_GRACE_MS);
    assert.deepEqual(await userTexts(game.id), [
      "Controlled integration fixture",
      AUTO_CONTINUE_TEXT,
    ]);
    assert.equal(wakes.length, 1, "only the first response's wake was sent");
    assert.equal(agentCallCount(), 3, "the first response and the page's two turns, nothing more");
    assert.equal((await sessionLease(game.id)).lease, null);
    noFailureLogged(logged);
  });

  await t.test("K5: a wake without the secret or with a bad id is refused", async (s) => {
    s.after(await listenForWakes(true));
    const who = await member();
    const game = await productionStartGame(who.id);
    const path = continuePath(game.id, game.id);
    assert.equal((await sendWake(path, null)).status, 401);
    assert.equal((await sendWake(path, "Bearer wrong-secret-of-the-same-size")).status, 401);
    assert.equal((await sendWake(path, WAKE_SECRET)).status, 401);
    assert.equal((await sendWake(continuePath("not-a-uuid", game.id))).status, 400);
    assert.equal((await sendWake(continuePath(game.id, "not-a-uuid"))).status, 400);
    await delay(2 * WAKE_GRACE_MS);
    assert.deepEqual(await userTexts(game.id), []);
  });

  const instruction = { kind: "user", text: "go" };
  // A run that has an instruction and a response that ended at its time limit.
  const timedOutRun = async (extra: object[] = []) => {
    const owner = await member();
    const game = await productionStartGame(owner.id);
    await seedEvents(game.id, [instruction, TIMEOUT_ERROR, ...extra]);
    return { game, owner };
  };
  await t.test("K5: a wake with nothing to continue does nothing", async (s) => {
    const logged: string[] = [];
    s.mock.method(
      console,
      "error",
      (...args: unknown[]) => void logged.push(args.map(String).join(" ")),
    );
    s.after(await listenForWakes(true));
    await setLimit("open_runs_per_player", 10);
    await setLimit("auto_continue_turns", 1);
    const refused: [string, (gameId: string, ownerId: string) => Promise<unknown>][] = [
      ["an ended run", (id) => pool.query("UPDATE ctf.games SET status='ended' WHERE id=$1", [id])],
      [
        "a caught run",
        (id) => pool.query("UPDATE ctf.games SET status='caught' WHERE id=$1", [id]),
      ],
      [
        "a run past its end",
        (id) =>
          pool.query("UPDATE ctf.games SET ends_at=now()-interval '1 minute' WHERE id=$1", [id]),
      ],
      [
        "a stop",
        (id) =>
          pool.query(
            `UPDATE ctf.events SET data=data-'autoContinue' WHERE game_id=$1 AND data->>'kind'='error'`,
            [id],
          ),
      ],
      [
        "a count at the limit",
        (id) => seedEvents(id, [{ kind: "user", text: AUTO_CONTINUE_TEXT }, TIMEOUT_ERROR]),
      ],
      ["a lease held by another sender", (id, ownerId) => claimGame(id, ownerId)],
    ];
    const cases = [];
    for (const [name, arrange] of refused) {
      const { game, owner } = await timedOutRun();
      await arrange(game.id, owner.id);
      cases.push({ name, id: game.id, path: continuePath(game.id, game.id) });
    }
    const { game: other } = await timedOutRun();
    cases.push({
      name: "a session not in the run",
      id: other.id,
      path: continuePath(other.id, randomUUID()),
    });
    // The same setup with nothing in the way is continued, so the cases above are refused for their
    // own reasons.
    const control = await timedOutRun();
    for (const { path } of cases) assert.equal((await sendWake(path)).status, 202);
    assert.equal((await sendWake(continuePath(control.game.id, control.game.id))).status, 202);
    await eventually(
      async () => (await userTexts(control.game.id)).includes(AUTO_CONTINUE_TEXT),
      "the control run to continue",
    );
    await delay(2 * WAKE_GRACE_MS);
    for (const { name, id } of cases) {
      const continues = (await userTexts(id)).filter((text) => text === AUTO_CONTINUE_TEXT).length;
      assert.equal(continues, name === "a count at the limit" ? 1 : 0, name);
    }
    assert.equal(agentCallCount(), 2, "only the control run's turn reached the agent");
    noFailureLogged(logged);
  });

  await t.test(
    "K13: a session whose stop mark outlived its response is not continued",
    async (s) => {
      s.after(await listenForWakes(true));
      const { releaseSessionLease, requestSessionStop } = await import("../../lib/sessions");
      // The state a Stop between the timeout error and the lease release leaves behind.
      const marked = await timedOutRun();
      await pool.query("UPDATE ctf.agent_sessions SET stop_requested_at=now() WHERE id=$1", [
        marked.game.id,
      ]);
      assert.equal((await sendWake(continuePath(marked.game.id, marked.game.id))).status, 202);
      await delay(3 * WAKE_GRACE_MS);
      assert.deepEqual(await userTexts(marked.game.id), ["go"]);
      assert.equal(agentCallCount(), 0);
      // The release keeps the mark, and the next claim takes it away.
      const { game, owner } = await timedOutRun();
      const leased = await claimGame(game.id, owner.id);
      assert.equal(await requestSessionStop(game.id, game.id, owner.id), true);
      await releaseSessionLease(game.id, game.id, leased.lease!);
      assert.ok((await sessionLease(game.id)).stop_requested_at, "the release cleared the stop");
      await claimGame(game.id, owner.id);
      assert.equal((await sessionLease(game.id)).stop_requested_at, null);
    },
  );

  await t.test(
    "K13c: an automatic claim refuses a stopped session, a manual one takes it over",
    async () => {
      const { claimSession } = await import("../../lib/sessions");
      const { continueSession, setContinueGrace } = await import("../../lib/server-continue");
      const { game, owner } = await timedOutRun();
      await pool.query("UPDATE ctf.agent_sessions SET stop_requested_at=now() WHERE id=$1", [
        game.id,
      ]);
      // A Stop that lands after the eligibility read and before the claim still wins.
      await assert.rejects(
        claimSession(game.id, game.id, owner.id, { auto: true }),
        (error: Error & { status?: number }) =>
          error.status === 409 && error.message === "This session was stopped.",
      );
      assert.equal((await sessionLease(game.id)).lease, null, "a refused claim took the lease");
      assert.ok(
        (await sessionLease(game.id)).stop_requested_at,
        "a refused claim cleared the stop",
      );
      // The server's own turn ends there, quietly.
      setContinueGrace(0);
      try {
        await continueSession(game.id, game.id);
      } finally {
        setContinueGrace();
      }
      assert.deepEqual(await userTexts(game.id), ["go"]);
      // The page's automatic send is refused with a 409 and records nothing.
      const refused = await postPrompt(owner, game.id, { auto: true });
      assert.equal(refused.status, 409);
      assert.deepEqual(await userTexts(game.id), ["go"]);
      assert.equal(agentCallCount(), 0);
      // A manual send takes the session over and clears the mark.
      const manual = await postPrompt(owner, game.id, { prompt: "my own instruction" });
      assert.equal(manual.status, 200);
      await manual.text();
      await eventually(released(game.id), "the response to finish");
      assert.deepEqual(await userTexts(game.id), ["go", "my own instruction"]);
      assert.equal((await sessionLease(game.id)).stop_requested_at, null);
    },
  );

  await t.test(
    "K13b: a Stop during the grace window is applied and nothing continues",
    async (s) => {
      s.after(await listenForWakes(true));
      const { game, owner } = await timedOutRun();
      assert.equal((await sendWake(continuePath(game.id, game.id))).status, 202);
      assert.deepEqual(await (await stopRoute(owner, game.id, game.id)).json(), { applied: true });
      await delay(3 * WAKE_GRACE_MS);
      assert.deepEqual(await userTexts(game.id), ["go"]);
      assert.equal(agentCallCount(), 0);
    },
  );

  await t.test("K5: End run during the grace window leaves nothing to continue", async (s) => {
    const logged: string[] = [];
    s.mock.method(
      console,
      "error",
      (...args: unknown[]) => void logged.push(args.map(String).join(" ")),
    );
    s.after(await listenForWakes(true));
    const { game, owner } = await timedOutRun();
    assert.equal((await sendWake(continuePath(game.id, game.id))).status, 202);
    const { endRun } = await import("../../lib/games");
    assert.equal((await endRun(game.id, owner.id)).status, "ended");
    await delay(2 * WAKE_GRACE_MS);
    assert.deepEqual(await userTexts(game.id), ["go"]);
    assert.equal(agentCallCount(), 0);
    noFailureLogged(logged);
  });

  await t.test(
    "K5: a server turn the budget cannot pay exhausts the run and ends the chain",
    async (s) => {
      s.after(await listenForWakes(true));
      const { game } = await timedOutRun();
      await pool.query(`UPDATE ctf.games SET budget_microdollars=${PLAYER_SPENT} WHERE id=$1`, [
        game.id,
      ]);
      assert.equal((await sendWake(continuePath(game.id, game.id))).status, 202);
      await eventually(
        async () => (await row(game.id)).status === "exhausted",
        "the server turn to exhaust the run",
      );
      await eventually(released(game.id), "the response to end");
      await delay(2 * WAKE_GRACE_MS);
      assert.deepEqual(await userTexts(game.id), ["go", AUTO_CONTINUE_TEXT]);
      assert.equal(wakes.length, 1, "no wake follows a turn that ended in a 402");
    },
  );
});
