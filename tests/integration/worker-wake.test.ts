import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { wakeContinue, wakeWorker } from "../../lib/worker-wake";

// W8 (docs/plans/off-fly.md): the wake request, against a real loopback server. It needs no database.
assert.equal(process.env.NODE_ENV, "test", "Use npm run test:integration");
const SECRET = "synthetic-cron-secret-that-must-not-leak";
const ENV_KEYS = [
  "CRON_SECRET",
  "MONITOR_WORK_URL",
  "WAKE_ORIGIN",
  "SITE_URL",
  "VERCEL_ENV",
  "VERCEL_URL",
  "VERCEL_BRANCH_URL",
  "VERCEL_PROJECT_PRODUCTION_URL",
] as const;

await test("the worker wake", { timeout: 60_000 }, async (t) => {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const logged: string[] = [];
  t.mock.method(console, "error", (line: unknown) => void logged.push(String(line)));
  t.beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.CRON_SECRET = SECRET;
    logged.length = 0;
  });
  t.after(() => {
    for (const key of ENV_KEYS)
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
  });

  type Received = { method?: string; url?: string; authorization?: string; body: string };
  const listen = async (answer: (response: ServerResponse) => void) => {
    const received: Received[] = [];
    const server = createServer((request: IncomingMessage, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        received.push({
          method: request.method,
          url: request.url,
          authorization: request.headers.authorization,
          body,
        });
        answer(response);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    return { received, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  const accepted = (response: ServerResponse) => void response.writeHead(202).end();
  const failures = () =>
    logged.map((line) => JSON.parse(line)).filter((entry) => entry.event === "worker.wake.failed");
  const assertNoSecretLogged = () =>
    assert.ok(!logged.some((line) => line.includes(SECRET)), "the secret is never logged");

  await t.test("W8: a wake posts to MONITOR_WORK_URL with the bearer secret", async () => {
    const target = await listen(accepted);
    process.env.MONITOR_WORK_URL = `${target.origin}/api/monitor/work`;
    assert.equal(await wakeWorker(), undefined);
    assert.deepEqual(target.received, [
      { method: "POST", url: "/api/monitor/work", authorization: `Bearer ${SECRET}`, body: "" },
    ]);
    assert.deepEqual(failures(), []);
  });

  await t.test("W8: without MONITOR_WORK_URL it posts to the public origin", async () => {
    const target = await listen(accepted);
    process.env.SITE_URL = `${target.origin}/`;
    await wakeWorker();
    assert.equal(target.received.length, 1);
    assert.equal(target.received[0].url, "/api/monitor/work");
    assert.equal(target.received[0].authorization, `Bearer ${SECRET}`);
  });

  await t.test(
    "W8: WAKE_ORIGIN is the origin of every wake, MONITOR_WORK_URL still wins for the monitor",
    async () => {
      const target = await listen(accepted);
      const other = await listen(accepted);
      process.env.WAKE_ORIGIN = `${target.origin}/`;
      process.env.SITE_URL = "https://flags.integration.test";
      await wakeWorker();
      await wakeContinue("game-id", "session-id");
      assert.deepEqual(
        target.received.map(({ url, authorization }) => [url, authorization]),
        [
          ["/api/monitor/work", `Bearer ${SECRET}`],
          ["/api/games/game-id/sessions/session-id/continue", `Bearer ${SECRET}`],
        ],
      );
      process.env.MONITOR_WORK_URL = `${other.origin}/api/monitor/work`;
      await wakeWorker();
      await wakeContinue("game-id", "session-id");
      assert.equal(other.received.length, 1, "the monitor's override is used for the monitor only");
      assert.equal(target.received.length, 3);
      assert.deepEqual(failures(), []);
    },
  );

  await t.test(
    "W8: WAKE_ORIGIN is ignored on Vercel, where the public origin is the target",
    async () => {
      const decoy = await listen(accepted);
      const real = await listen(accepted);
      process.env.WAKE_ORIGIN = decoy.origin;
      process.env.SITE_URL = real.origin;
      process.env.VERCEL_ENV = "preview";
      await wakeContinue("game-id", "session-id");
      await wakeWorker();
      assert.deepEqual(decoy.received, [], "a wake went to WAKE_ORIGIN on Vercel");
      assert.deepEqual(
        real.received.map(({ url }) => url),
        ["/api/games/game-id/sessions/session-id/continue", "/api/monitor/work"],
      );
    },
  );

  await t.test(
    "W8: a failed continue wake logs continue.wake.failed and never rejects",
    async () => {
      const target = await listen((response) => void response.writeHead(500).end());
      process.env.WAKE_ORIGIN = target.origin;
      assert.equal(await wakeContinue("game-id", "session-id"), undefined);
      assert.deepEqual(
        logged.map((line) => JSON.parse(line)),
        [{ event: "continue.wake.failed", reason: "status 500" }],
      );
      logged.length = 0;
      delete process.env.WAKE_ORIGIN;
      delete process.env.SITE_URL;
      assert.equal(await wakeContinue("game-id", "session-id"), undefined);
      assert.deepEqual(
        logged.map((line) => JSON.parse(line)),
        [{ event: "continue.wake.failed", reason: "unconfigured" }],
      );
      assertNoSecretLogged();
    },
  );

  await t.test("W8: a self-wake carries its progress time", async () => {
    const target = await listen(accepted);
    process.env.MONITOR_WORK_URL = `${target.origin}/api/monitor/work`;
    await wakeWorker({ progressAt: 1234 });
    assert.equal(target.received.length, 1);
    assert.deepEqual(JSON.parse(target.received[0].body), { progressAt: 1234 });
  });

  await t.test(
    "W8: a non-202 answer is logged with its status, and a redirect is not followed",
    async () => {
      const other = await listen(accepted);
      for (const [status, headers] of [
        [500, {}],
        [307, { location: `${other.origin}/elsewhere` }],
      ] as const) {
        const target = await listen((response) => void response.writeHead(status, headers).end());
        process.env.MONITOR_WORK_URL = `${target.origin}/api/monitor/work`;
        logged.length = 0;
        assert.equal(await wakeWorker(), undefined, "never rejects");
        assert.deepEqual(failures(), [{ event: "worker.wake.failed", reason: `status ${status}` }]);
        assert.equal(other.received.length, 0, "no redirect target is called");
        assertNoSecretLogged();
      }
    },
  );

  await t.test("W8: a server that never answers times out", async () => {
    const target = await listen(() => {});
    process.env.MONITOR_WORK_URL = `${target.origin}/api/monitor/work`;
    const started = Date.now();
    assert.equal(await wakeWorker(), undefined);
    const took = Date.now() - started;
    assert.ok(took >= 4_500 && took < 8_000, `gave up after 5 seconds, took ${took} ms`);
    assert.deepEqual(failures(), [{ event: "worker.wake.failed", reason: "TimeoutError" }]);
    assertNoSecretLogged();
  });

  await t.test("W8: a refused connection is logged without its target", async () => {
    process.env.MONITOR_WORK_URL = "http://127.0.0.1:1/api/monitor/work";
    assert.equal(await wakeWorker(), undefined);
    assert.equal(failures().length, 1);
    assert.match(failures()[0].reason, /^\w+$/);
    assertNoSecretLogged();
  });

  await t.test("W8: an unusable configuration sends nothing and logs `unconfigured`", async () => {
    const target = await listen(accepted);
    const cases: [string, () => void][] = [
      [
        "no secret",
        () => (
          (process.env.MONITOR_WORK_URL = `${target.origin}/x`),
          delete process.env.CRON_SECRET
        ),
      ],
      ["no origin", () => void 0],
      ["http that is not loopback", () => (process.env.MONITOR_WORK_URL = "http://example.test/x")],
      ["http on localhost", () => (process.env.MONITOR_WORK_URL = "http://localhost:3000/x")],
      ["a malformed address", () => (process.env.MONITOR_WORK_URL = "not a url")],
      ["http through the origin", () => (process.env.SITE_URL = "http://example.test")],
    ];
    const fetched: string[] = [];
    const inner = globalThis.fetch;
    t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
      fetched.push(String(input));
      return inner(input, init);
    });
    for (const [name, arrange] of cases) {
      for (const key of ENV_KEYS) delete process.env[key];
      process.env.CRON_SECRET = SECRET;
      arrange();
      logged.length = 0;
      assert.equal(await wakeWorker(), undefined, name);
      assert.deepEqual(failures(), [{ event: "worker.wake.failed", reason: "unconfigured" }], name);
      assertNoSecretLogged();
    }
    assert.deepEqual(fetched, [], "no request left the process");
    assert.deepEqual(target.received, []);
  });
});
