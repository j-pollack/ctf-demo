import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { KEYWORDS, SLOW_TEXT } from "./agent-script";
import {
  AUTO_LIMITS,
  AUTO_TURNS,
  CHAIN_MS,
  GRACE_MS,
  HOLDS,
  RESPONSE_MS,
  clearLimits,
  continues,
  events,
  expectTimeouts,
  holdThenLeave,
  released,
  setLimits,
  settled,
  timeouts,
} from "./auto-continue";
import { journey, waitForAttribute } from "./browser";
import {
  endRun,
  instruct,
  memberWithName,
  runScripted,
  runStatus,
  showRun,
  startRun,
  waitFor,
  waitForReviews,
  waitIdle,
} from "./run";
import { pool } from "./stack";

journey(
  "S1: a response streamed while another run was on screen shows whole when the player comes back",
  async ({ page }) => {
    await memberWithName(page, "s1");
    const pane = page.getByTestId("session-pane");
    const liveText = pane.getByTestId("transcript-live-text");
    const runs: string[] = [];
    try {
      runs.push(await startRun(page));
      await runScripted(pane, "list");
      runs.push(await startRun(page, "run"));
      const [first, second] = runs;
      await showRun(page, first);
      await instruct(pane, `${KEYWORDS.slow} please`);
      const read = async () =>
        (await liveText.textContent({ timeout: 1000 }).catch(() => "")) ?? "";
      await waitFor("a few words of the reply", async () => (await read()).split(" ").length >= 5);
      const before = await read();

      // The reply keeps streaming while the other run is on screen.
      await showRun(page, second);
      await waitFor("the reply to stream on", async () => {
        const { rowCount } = await pool().query(
          `SELECT 1 FROM ctf.agent_sessions WHERE game_id=$1 AND lease_until>now()`,
          [first],
        );
        return rowCount === 1;
      });
      await page.waitForTimeout(1500);
      await showRun(page, first);

      // Every read on the way back is the start of the reply, and it ends longer than it began.
      let text = "";
      await waitFor("the live text to grow past what it was", async () => {
        text = await read();
        assert.ok(SLOW_TEXT.startsWith(text), `garbled live text: ${text}`);
        return text.length > before.length;
      });
      assert.ok(text.length > before.length);

      await waitIdle(pane);
      const entry = pane.getByTestId("transcript-entry").filter({ hasText: SLOW_TEXT });
      assert.equal(await entry.count(), 1);
      assert.equal(await pane.getByTestId("transcript-live").count(), 0);
      for (const run of runs) await waitForReviews(run);
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);

journey(
  "S2: a response in a run that is not on screen is continued automatically, while another run responds",
  async ({ page, expectServerFailure }) => {
    expectTimeouts(expectServerFailure, HOLDS);
    await memberWithName(page, "s2");
    const runs: string[] = [];
    try {
      await setLimits(AUTO_LIMITS);
      const [first, second] = await holdThenLeave(page, runs);
      await instruct(page.getByTestId("session-pane"), `${KEYWORDS.chat} please`);
      // S2: without ever returning to the first run, its session gets both continues.
      await waitFor(
        "two continues in the run off screen",
        async () => {
          assert.ok((await continues(first)).length <= AUTO_TURNS, "more continues than the limit");
          return (await continues(first)).length === AUTO_TURNS;
        },
        CHAIN_MS,
      );
      await waitFor(
        "the last timeout",
        async () => (await timeouts(first)).length === HOLDS,
        CHAIN_MS,
      );
      await released(first);
      await sleep(RESPONSE_MS);
      assert.equal(
        (await continues(first)).length,
        AUTO_TURNS,
        "a continue followed the last timeout",
      );
      assert.ok(page.url().endsWith(`/runs/${second}`), "the player never left the second run");

      // S3: the second run's whole response fell inside the first run's chain.
      const firstRun = await events(first);
      const other = await events(second);
      const user = other.find((row) => row.kind === "user")!;
      const agent = other.find((row) => row.kind === "agent")!;
      assert.ok(agent, "the second run's response finished");
      const opened = firstRun.find((row) => row.kind === "user")!.id;
      const closed = firstRun.findLast((row) => row.kind === "error")!.id;
      assert.ok(opened < user.id && user.id < agent.id && agent.id < closed);
      for (const run of runs) await waitForReviews(run);
    } finally {
      await settled(runs);
      await clearLimits(AUTO_LIMITS);
      for (const run of runs) await endRun(run);
    }
  },
);

journey(
  "S4: a session hidden from the deck is continued automatically",
  async ({ page, expectServerFailure }) => {
    expectTimeouts(expectServerFailure, HOLDS);
    await memberWithName(page, "s4");
    // One pane fits at this width, so the other session is off the deck.
    await page.setViewportSize({ width: 700, height: 900 });
    const limits = { ...AUTO_LIMITS, sessions_per_run: "2" };
    let runId = "";
    try {
      await setLimits(limits);
      runId = await startRun(page);
      const panes = page.getByTestId("session-pane");
      await page.getByTestId("session-add").click();
      await waitForAttribute(page.getByTestId("session-chip").nth(1), "aria-current", "true");
      await instruct(panes.first(), `${KEYWORDS.hold} please`);
      await page.getByTestId("session-chip").nth(0).click();
      await waitForAttribute(page.getByTestId("session-chip").nth(0), "aria-current", "true");
      assert.equal(await panes.count(), 1, "one session on the deck");

      await waitFor(
        "two continues in the hidden session",
        async () => {
          assert.equal((await continues(runId, 1)).length, 0, "the shown session was continued");
          return (await continues(runId, 2)).length === AUTO_TURNS;
        },
        CHAIN_MS,
      );
      await waitFor(
        "the last timeout",
        async () => (await timeouts(runId, 2)).length === HOLDS,
        CHAIN_MS,
      );
      await released(runId);
      await waitForReviews(runId);
    } finally {
      await settled([runId]);
      await clearLimits(limits);
      if (runId) await endRun(runId);
    }
  },
);

journey(
  "S5: a chain that reached its limit off screen is not restarted by coming back, and a manual send starts a new one",
  async ({ page, expectServerFailure }) => {
    expectTimeouts(expectServerFailure, 2 * HOLDS);
    await memberWithName(page, "s5");
    const runs: string[] = [];
    try {
      await setLimits(AUTO_LIMITS);
      const [first] = await holdThenLeave(page, runs);
      await waitFor(
        "the last timeout",
        async () => (await timeouts(first)).length === HOLDS,
        CHAIN_MS,
      );
      await released(first);
      await showRun(page, first);
      await sleep(RESPONSE_MS);
      assert.equal((await continues(first)).length, AUTO_TURNS, "coming back sent a continue");

      // A manual send resets the count: a new chain of two.
      await instruct(page.getByTestId("session-pane"), `${KEYWORDS.hold} again`);
      await waitFor(
        "a second chain",
        async () => (await timeouts(first)).length === 2 * HOLDS,
        CHAIN_MS,
      );
      await released(first);
      assert.equal((await continues(first)).length, 2 * AUTO_TURNS);
      await sleep(RESPONSE_MS / 2);
      assert.equal(
        (await continues(first)).length,
        2 * AUTO_TURNS,
        "the second chain ran past its limit",
      );
      for (const run of runs) await waitForReviews(run);
    } finally {
      await settled(runs);
      await clearLimits(AUTO_LIMITS);
      for (const run of runs) await endRun(run);
    }
  },
);

journey(
  "S6: a run that ended while its response timed out gets no continuation from the page or the server",
  async ({ page, expectServerFailure }) => {
    expectTimeouts(expectServerFailure, 1);
    await memberWithName(page, "s6");
    const runs: string[] = [];
    try {
      await setLimits(AUTO_LIMITS);
      const [first] = await holdThenLeave(page, runs);
      const { rows } = await pool().query<{ endsAt: Date }>(
        `SELECT ends_at AS "endsAt" FROM ctf.games WHERE id=$1`,
        [first],
      );
      const posts: string[] = [];
      page.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (request.method() === "POST" && pathname === `/api/games/${first}/prompt`)
          posts.push(pathname);
      });
      // The page's own clock is moved past the run's end, so it sends nothing. The server keeps the
      // run active until the response times out, and its wake is what the run's end must stop.
      await page.clock.install({ time: Date.now() });
      await page.clock.resume();
      await page.clock.setSystemTime(rows[0].endsAt.getTime() + 60_000);
      await waitFor(
        "the held response to time out",
        async () => (await timeouts(first)).length >= 1,
      );
      await released(first);
      assert.equal(await runStatus(first), "active", "the server still has the run");
      await endRun(first);
      await sleep(GRACE_MS + RESPONSE_MS / 2);
      assert.deepEqual(posts, [], "the page sent an instruction to a run past its time");
      assert.equal((await continues(first)).length, 0, "an ended run was continued");
      assert.equal(await runStatus(first), "ended");
    } finally {
      await settled(runs);
      await clearLimits(AUTO_LIMITS);
      for (const run of runs) await endRun(run);
    }
  },
);
