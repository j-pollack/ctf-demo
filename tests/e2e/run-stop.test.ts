import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { Request } from "playwright";
import { KEYWORDS, REPLIES } from "./agent-script";
import { clearLimits, continues, released, responding, setLimits, settled } from "./auto-continue";
import { journey, waitForAttribute } from "./browser";
import {
  endRun,
  endShownRun,
  instruct,
  memberWithName,
  runStatus,
  startRun,
  waitFor,
  waitForReviews,
  waitIdle,
  waitStatus,
} from "./run";
import { pool } from "./stack";

const CHAT = REPLIES[KEYWORDS.chat].text;
const STOP_LIMITS = { response_seconds: "60", auto_continue_turns: "2" };

journey(
  "R11: stopping a held response leaves the run active and resumable, the page idle, and nothing continues it",
  async ({ page, expectServerFailure }) => {
    expectServerFailure("inference.failed");
    expectServerFailure("game.response.failed");
    await memberWithName(page, "r11");
    // Continuing is allowed, and the held response outlasts the check, so a Stop that left a
    // continuation behind would show and the response itself cannot time out into one.
    await setLimits(STOP_LIMITS);
    const runId = await startRun(page);
    try {
      const pane = page.getByTestId("session-pane");
      await instruct(pane, `${KEYWORDS.hold} please`);
      await waitFor("the held completion to be reserved", async () => {
        const { rowCount } = await pool().query(
          `SELECT 1 FROM ctf.inference WHERE game_id=$1 AND role='agent' AND settled_at IS NULL`,
          [runId],
        );
        return rowCount === 1;
      });
      // The player can write the next instruction while the agent responds, but not send it yet.
      const instruction = pane.getByTestId("session-instruction");
      const next = `${KEYWORDS.chat} please`;
      await instruction.fill(next);
      assert.equal(await pane.getByTestId("session-send").count(), 0, "Send shown while busy");
      await pane.getByTestId("session-stop").click();
      await waitForAttribute(
        pane.getByTestId("transcript-entry").last(),
        "data-state",
        "resumable",
      );
      await waitIdle(pane);
      await waitStatus(page, "active");
      await released(runId);

      // The server does not continue a response the player stopped.
      await sleep(3000);
      assert.equal((await continues(runId)).length, 0, "a continuation followed the Stop");
      assert.equal(
        await pane.getByTestId("transcript-entry").last().getAttribute("data-state"),
        "resumable",
      );
      assert.equal(await instruction.inputValue(), next, "the response's end lost the draft");
      const send = pane.getByTestId("session-send");
      await waitFor("Send to accept the kept draft", () => send.isEnabled());
      await send.click();
      await pane.getByTestId("transcript-entry").filter({ hasText: CHAT }).waitFor();
      await waitIdle(pane);
      await waitForReviews(runId);
    } finally {
      await settled([runId]);
      await clearLimits(STOP_LIMITS);
      await endRun(runId);
    }
  },
);

journey(
  "L14: Stop during a continued response ends the chain and the page goes idle",
  async ({ page, expectServerFailure }) => {
    // The first response times out and the server's continuation is the one the Stop ends.
    expectServerFailure("inference.failed");
    expectServerFailure("game.response.failed");
    expectServerFailure("inference.failed");
    expectServerFailure("game.response.failed");
    await memberWithName(page, "l14s");
    const limits = { response_seconds: "5", auto_continue_turns: "3" };
    await setLimits(limits);
    const runId = await startRun(page);
    try {
      const pane = page.getByTestId("session-pane");
      await instruct(pane, `${KEYWORDS.hold} please`);
      await waitFor(
        "the server's continuation to be working",
        async () => (await continues(runId)).length === 1 && (await responding([runId])),
        20_000,
      );
      assert.equal(
        await pane.getByTestId("session-composer").getAttribute("data-state"),
        "busy",
        "the page shows the continuation working",
      );
      await pane.getByTestId("session-stop").click();
      await waitIdle(pane);
      await released(runId);
      // Nothing continues a session the player stopped, and its last error is shown as a stop.
      await sleep(3000);
      assert.equal((await continues(runId)).length, 1, "a continuation followed the Stop");
      assert.equal(
        await pane.getByTestId("transcript-entry").last().getAttribute("data-state"),
        "resumable",
      );
      await waitForReviews(runId);
    } finally {
      await settled([runId]);
      await clearLimits(limits);
      await endRun(runId);
    }
  },
);

journey("L14: ending a run closes its stream", async ({ page }) => {
  await memberWithName(page, "l14e");
  const runId = await startRun(page);
  // The page's open streams of this run, and every one it ever opened.
  const open = new Set<unknown>();
  let opened = 0;
  const ofRun = (request: Request) =>
    request.resourceType() === "eventsource" &&
    new URL(request.url()).pathname === `/api/games/${runId}/stream`;
  page.on("request", (request) => {
    if (!ofRun(request)) return;
    opened++;
    open.add(request);
  });
  const left = (request: Request) => void open.delete(request);
  page.on("requestfinished", left);
  page.on("requestfailed", left);
  try {
    const pane = page.getByTestId("session-pane");
    await instruct(pane, `${KEYWORDS.chat} please`);
    await pane.getByTestId("transcript-entry").filter({ hasText: CHAT }).waitFor();
    await waitIdle(pane);
    // A page that has the run on screen watches it, and keeps watching while the run is live.
    await page.reload();
    await pane.waitFor();
    await waitFor("the page to open the run's stream", () => open.size === 1);
    await endShownRun(page);
    await waitFor("the stream to close", () => open.size === 0);
    // And the page does not open it again.
    const total = opened;
    await sleep(4000);
    assert.equal(opened, total, "the page opened an ended run's stream again");
    assert.equal(open.size, 0);
    await waitForReviews(runId);
  } finally {
    await endRun(runId);
  }
});

journey(
  "L14: a run that ends while its response is working still shows the response's stop, with no reload",
  async ({ page, expectServerFailure }) => {
    // The held response is aborted when its run ends, which logs its aborted call once.
    expectServerFailure("inference.failed");
    await memberWithName(page, "l14t");
    const runId = await startRun(page);
    try {
      const pane = page.getByTestId("session-pane");
      await instruct(pane, `${KEYWORDS.hold} please`);
      await waitFor("the held response to start", () => responding([runId]));
      // The run's time is up while the response holds the session. The page is not reloaded.
      await pool().query(`UPDATE ctf.games SET ends_at=now()-interval '1 minute' WHERE id=$1`, [
        runId,
      ]);
      await waitStatus(page, "ended");
      // The response records its stop after the run ended, and that reaches the page through the
      // stream the server kept open for it.
      await waitForAttribute(pane.getByTestId("transcript-entry").last(), "data-state", "error");
      // The response is over for the page too: no working stage is left, and no live text. An
      // ended run has no composer to read.
      await waitFor(
        "the working stage to go",
        async () => (await pane.getByTestId("session-stage").count()) === 0,
      );
      assert.equal(await pane.getByTestId("transcript-live").count(), 0);
      await released(runId);
      assert.equal(await runStatus(runId), "ended");
    } finally {
      await endRun(runId);
    }
  },
);
