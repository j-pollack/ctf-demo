import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { Locator } from "playwright";
import { CONTINUE, KEYWORDS, SLOW_TEXT } from "./agent-script";
import {
  AUTO_LIMITS,
  AUTO_TURNS,
  CHAIN_MS,
  HOLDS,
  clearLimits,
  continues,
  expectTimeouts,
  released,
  responding,
  setLimits,
  settled,
  timeouts,
} from "./auto-continue";
import { journey, signIn } from "./browser";
import {
  endRun,
  instruct,
  memberWithName,
  runStatus,
  settleHolds,
  startRun,
  waitFor,
  waitForReviews,
  waitIdle,
} from "./run";
import { pool } from "./stack";

const TURNS = 2;

const LIMITS = { response_seconds: "5", auto_continue_turns: String(TURNS) };

// Watches a continued response until the chain's last timeout shows. The player's transcript reads
// as one long turn while it runs: the instruction alone, with no marker and no timeout between the
// turns. The composer is read first, so an idle composer seen before the last timeout shows means
// the page lost track of a running response. Returns the live text read on the way, in order.
async function oneTurnUntilStopped(pane: Locator, within: number) {
  const items = pane.getByTestId("transcript-entry");
  const composer = pane.getByTestId("session-composer");
  const live = pane.getByTestId("transcript-live-text");
  const reads: string[] = [];
  for (const deadline = Date.now() + within; Date.now() < deadline; await sleep(50)) {
    const state = await composer.getAttribute("data-state");
    const shown = await Promise.all(
      (await items.all()).map((item) => item.getAttribute("data-state")),
    );
    const text = (await live.textContent({ timeout: 100 }).catch(() => "")) ?? "";
    if (text) reads.push(text);
    if (shown.join() === "user,resumable") return reads;
    assert.deepEqual(shown, ["user"], "the transcript showed a marker or a timeout mid-chain");
    assert.equal(state, "busy", "the composer went idle during a continued response");
  }
  throw new Error("the continued response never stopped");
}

journey(
  "R12: a response that reaches its time limit is continued by the server, streaming live in the same page, up to the turn limit",
  async ({ page, expectServerFailure }) => {
    // Each of the three responses times out and logs this pair.
    for (let response = 0; response <= TURNS; response++) {
      expectServerFailure("inference.failed");
      expectServerFailure("game.response.failed");
    }
    await memberWithName(page, "r12");
    let runId = "";
    try {
      // The page reads the turn limit when it is server-rendered, so store both before /play loads.
      await setLimits(LIMITS);
      runId = await startRun(page);
      const pane = page.getByTestId("session-pane");
      const items = pane.getByTestId("transcript-entry");
      const instruction = pane.getByTestId("session-instruction");
      // Everything the page sends to the app's prompt route: the player's instruction, and no more.
      const posts: string[] = [];
      page.on("request", (request) => {
        if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/prompt"))
          posts.push(request.url());
      });
      await instruct(pane, `${KEYWORDS.slow} please`);

      // A draft typed meanwhile does not pause the chain, and the chain does not take it away.
      await instruction.fill("a draft of my own");
      const reads = await oneTurnUntilStopped(pane, CHAIN_MS * 2);

      // Every read of the live text is the start of the reply, and it started over for each of the
      // server's turns: the text of a turn ends where the next one begins from the first word again.
      for (const text of reads) assert.ok(SLOW_TEXT.startsWith(text), `garbled live text: ${text}`);
      const starts = reads.filter(
        (text, index) => index > 0 && text.length < reads[index - 1].length,
      );
      assert.equal(
        starts.length,
        TURNS,
        "the live text did not restart in each of the server's turns",
      );

      await waitIdle(pane);
      assert.equal(posts.length, 1, "the page sent more than the player's instruction");
      assert.deepEqual(
        await Promise.all((await items.all()).map((item) => item.getAttribute("data-state"))),
        ["user", "resumable"],
      );
      assert.equal(await instruction.inputValue(), "a draft of my own");
      assert.equal(await runStatus(runId), "active");
      const { rows } = await pool().query<{ text: string }>(
        `SELECT data->>'text' AS text FROM ctf.events
         WHERE game_id=$1 AND data->>'kind'='user' ORDER BY id`,
        [runId],
      );
      assert.deepEqual(
        rows.map((row) => row.text),
        [`${KEYWORDS.slow} please`, CONTINUE, CONTINUE],
      );
      await waitForReviews(runId);
    } finally {
      // The limits stay until nothing is left to continue: a wake reads them when it fires.
      if (runId) await settled([runId]);
      await clearLimits(LIMITS);
      if (runId) await settleHolds(runId);
      if (runId) await endRun(runId);
    }
  },
);

journey(
  "L12: a second page opened mid-turn streams the same turn, with the text so far",
  async ({ page, fresh }) => {
    const email = await memberWithName(page, "l12");
    const runId = await startRun(page);
    try {
      const pane = page.getByTestId("session-pane");
      await instruct(pane, `${KEYWORDS.slow} please`);
      const first = pane.getByTestId("transcript-live-text");
      await waitFor("a few words on the first page", async () => {
        const text = (await first.textContent({ timeout: 100 }).catch(() => "")) ?? "";
        return text.split(" ").length >= 8;
      });

      // The second page opens while the reply is still arriving, and starts with the text so far.
      const other = await fresh();
      await signIn(other, email, `/runs/${runId}`);
      const second = other.getByTestId("session-pane").getByTestId("transcript-live-text");
      let opened = "";
      await waitFor("the text so far on the second page", async () => {
        opened = (await second.textContent({ timeout: 100 }).catch(() => "")) ?? "";
        return opened.split(" ").length >= 8;
      });
      assert.ok(SLOW_TEXT.startsWith(opened), `garbled live text: ${opened}`);

      // Both pages go on streaming the one reply and end with it whole.
      await waitFor("the reply to grow on the second page", async () => {
        const text = (await second.textContent({ timeout: 100 }).catch(() => "")) ?? "";
        assert.ok(SLOW_TEXT.startsWith(text), `garbled live text: ${text}`);
        return text.length > opened.length;
      });
      await waitIdle(pane);
      await waitIdle(other.getByTestId("session-pane"));
      for (const view of [pane, other.getByTestId("session-pane")]) {
        assert.equal(
          await view.getByTestId("transcript-entry").filter({ hasText: SLOW_TEXT }).count(),
          1,
        );
        assert.equal(await view.getByTestId("transcript-live").count(), 0);
      }
      await waitForReviews(runId);
    } finally {
      await endRun(runId);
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

      // With no page, each timeout is followed by the server's own continuation.
      await waitFor(
        "the server's first continue",
        async () => (await continues(runId)).length >= 1,
        CHAIN_MS,
      );

      // A new page opens the run mid-chain. The marker and the timeouts stay out of its transcript,
      // which reads as the one instruction still being answered, until the chain stops.
      const next = await fresh();
      await signIn(next, email, `/runs/${runId}`);
      const pane = next.getByTestId("session-pane");
      await pane.getByTestId("transcript-entry").first().waitFor();
      await oneTurnUntilStopped(pane, CHAIN_MS);
      assert.equal((await continues(runId)).length, AUTO_TURNS, "more continues than the limit");
      assert.equal((await timeouts(runId)).length, HOLDS);
      await released(runId);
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
