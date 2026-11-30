import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { KEYWORDS, REPLIES } from "./agent-script";
import { GRACE_MS, clearLimits, continues, released, setLimits, settled } from "./auto-continue";
import { journey, waitForAttribute } from "./browser";
import {
  endRun,
  instruct,
  memberWithName,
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
  "R11: stopping a held response ends its stream, leaves the run active and resumable, and nothing continues it",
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

      // Neither the page nor the server continues a response the player stopped.
      await sleep(GRACE_MS + 3000);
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
