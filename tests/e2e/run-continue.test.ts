import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { Locator } from "playwright";
import { CONTINUE, KEYWORDS } from "./agent-script";
import {
  AUTO_LIMITS,
  AUTO_TURNS,
  GRACE_MS,
  HOLDS,
  SERVER_CHAIN_MS,
  clearLimits,
  continues,
  expectTimeouts,
  holdThenLeave,
  released,
  responding,
  setLimits,
  settled,
  timeouts,
} from "./auto-continue";
import { TIMEOUT, journey, signIn, waitForAttribute } from "./browser";
import {
  endRun,
  entries,
  instruct,
  memberWithName,
  runStatus,
  startRun,
  waitFor,
  waitForReviews,
  waitIdle,
} from "./run";
import { pool } from "./stack";

const TURNS = 2;

const LIMITS = { response_seconds: "5", auto_continue_turns: String(TURNS) };

// Watches a continued response until its stopped entry shows. The composer is read first, so an
// idle composer seen before the entry is stopped means the page lost track of a running response.
async function busyUntilStopped(composer: Locator, stopped: Locator) {
  for (const deadline = Date.now() + TIMEOUT; Date.now() < deadline; await sleep(50)) {
    const state = await composer.getAttribute("data-state");
    if ((await stopped.count()) && (await stopped.getAttribute("data-state")) === "resumable")
      return;
    assert.equal(state, "busy", "the composer went idle during a continued response");
  }
  throw new Error("the continued response never stopped");
}

journey(
  "R12: a response that reaches its time limit is continued automatically, up to the turn limit",
  async ({ page, expectServerFailure }) => {
    // Each of the three held responses times out and logs this pair.
    for (let response = 0; response <= TURNS; response++) {
      expectServerFailure("inference.failed");
      expectServerFailure("game.response.failed");
    }
    await memberWithName(page, "r12");
    let runId = "";
    try {
      // The page reads the turn limit when it is server-rendered, so store both before /play loads.
      for (const [key, value] of Object.entries(LIMITS))
        await pool().query(
          `INSERT INTO ctf.settings(key,value) VALUES($1,$2)
           ON CONFLICT (key) DO UPDATE SET value=$2`,
          [key, value],
        );
      runId = await startRun(page);
      const pane = page.getByTestId("session-pane");
      const items = pane.getByTestId("transcript-entry");
      const instruction = pane.getByTestId("session-instruction");
      const composer = pane.getByTestId("session-composer");
      await instruct(pane, `${KEYWORDS.hold} please`);

      // Entries in order: the instruction, then each stopped response and each continue.
      await waitForAttribute(items.nth(1), "data-state", "resumable");
      await waitForAttribute(items.nth(2), "data-state", "user");
      await busyUntilStopped(composer, items.nth(3));
      assert.equal(await instruction.inputValue(), "", "a continue was put back in the field");
      await waitForAttribute(items.nth(4), "data-state", "user");
      await busyUntilStopped(composer, items.nth(5));

      // A third continue would be sent in the same render that shows the composer idle, so it
      // would be an entry by the time any later read of the run returns.
      await waitIdle(pane);
      await page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === `/api/games/${runId}`,
      );
      assert.deepEqual(
        await Promise.all((await items.all()).map((item) => item.getAttribute("data-state"))),
        ["user", "resumable", "user", "resumable", "user", "resumable"],
      );
      assert.equal(await instruction.inputValue(), "");
      assert.equal(await runStatus(runId), "active");
      const { rows } = await pool().query<{ text: string }>(
        `SELECT data->>'text' AS text FROM ctf.events
         WHERE game_id=$1 AND data->>'kind'='user' ORDER BY id`,
        [runId],
      );
      assert.deepEqual(
        rows.map((row) => row.text),
        [`${KEYWORDS.hold} please`, CONTINUE, CONTINUE],
      );
      await waitForReviews(runId);
    } finally {
      // The limits stay until nothing is left to continue: a wake reads them when it fires.
      if (runId) await settled([runId]);
      await pool().query(`DELETE FROM ctf.settings WHERE key=ANY($1)`, [Object.keys(LIMITS)]);
      if (runId) await endRun(runId);
    }
  },
);

journey(
  "K8: a response whose page closed is continued by the server, and a new page shows the turns",
  async ({ page, fresh, expectServerFailure }) => {
    expectTimeouts(expectServerFailure, HOLDS);
    const email = await memberWithName(page, "k8");
    let runId = "";
    try {
      await setLimits(AUTO_LIMITS);
      runId = await startRun(page);
      await instruct(page.getByTestId("session-pane"), `${KEYWORDS.hold} please`);
      await waitFor("the held response to start", () => responding([runId]));
      await page.close();

      // With no page, each timeout is followed by the server's own Continue. after the grace.
      await waitFor(
        "the server's two continues",
        async () => {
          assert.ok((await continues(runId)).length <= AUTO_TURNS, "more continues than the limit");
          return (await continues(runId)).length === AUTO_TURNS;
        },
        SERVER_CHAIN_MS,
      );
      await waitFor(
        "the last timeout",
        async () => (await timeouts(runId)).length === HOLDS,
        SERVER_CHAIN_MS,
      );
      await released(runId);

      const next = await fresh();
      await signIn(next, email, `/runs/${runId}`);
      const items = next.getByTestId("session-pane").getByTestId("transcript-entry");
      await waitFor("the transcript", async () => (await items.count()) === 2 * HOLDS);
      assert.deepEqual(
        (await entries(next.getByTestId("session-pane"))).map((entry) => entry.state),
        ["user", "resumable", "user", "resumable", "user", "resumable"],
      );
      // The chain is spent: neither the new page nor the server sends a third.
      await settled([runId]);
      assert.equal((await continues(runId)).length, AUTO_TURNS);
      await waitForReviews(runId);
    } finally {
      if (runId) await settled([runId]);
      await clearLimits(AUTO_LIMITS);
      if (runId) await endRun(runId);
    }
  },
);

journey(
  "K7b: an automatic send that loses to the server posts once for each refused turn, quietly, on screen or off",
  async ({ page, expectServerFailure, expectFailure }) => {
    // Both held runs time out HOLDS times.
    expectTimeouts(expectServerFailure, 2 * HOLDS);
    await memberWithName(page, "k7b");
    const runs: string[] = [];
    try {
      await setLimits(AUTO_LIMITS);
      // The page's own Continue. is slower than the grace, so the server's wins every turn.
      const posts = new Map<string, number>();
      await page.route(
        (url) => /^\/api\/games\/[^/]+\/prompt$/.test(url.pathname),
        async (route) => {
          const { prompt } = route.request().postDataJSON() as { prompt: string };
          if (prompt !== CONTINUE) return route.continue();
          const { pathname } = new URL(route.request().url());
          posts.set(pathname, (posts.get(pathname) ?? 0) + 1);
          await sleep(GRACE_MS + 1000);
          await route.continue();
        },
      );
      const [first, second] = await holdThenLeave(page, runs);
      expectFailure(409, `/api/games/${first}/prompt`);
      expectFailure(409, `/api/games/${second}/prompt`);
      // The second run, on screen, holds a response too.
      await instruct(page.getByTestId("session-pane"), `${KEYWORDS.hold} please`);

      for (const run of runs)
        await waitFor(
          `the chain of run ${run} to reach its limit`,
          async () => (await timeouts(run)).length === HOLDS,
          SERVER_CHAIN_MS + GRACE_MS,
        );
      await settled(runs);
      for (const run of runs)
        assert.equal((await continues(run)).length, AUTO_TURNS, `the server's continues of ${run}`);
      // On screen the page reads each turn the server ran, so it tries again at every timeout it
      // lost. A run off screen shows the page nothing but the first timeout.
      assert.equal(posts.get(`/api/games/${first}/prompt`), 1, "posts for the run off screen");
      assert.equal(
        posts.get(`/api/games/${second}/prompt`),
        AUTO_TURNS,
        "posts for the run on screen",
      );
      assert.equal(await page.getByTestId("run-error").count(), 0, "a refusal was shown");
      assert.equal(await page.getByTestId("session-error").count(), 0, "a refusal was shown");
      for (const run of runs) await waitForReviews(run);
    } finally {
      await settled(runs);
      await clearLimits(AUTO_LIMITS);
      for (const run of runs) await endRun(run);
    }
  },
);
