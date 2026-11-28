import assert from "node:assert/strict";
import { KEYWORDS, REPLIES } from "./agent-script";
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

journey(
  "R11: stopping a held response leaves the run active and resumable",
  async ({ page, expectServerFailure }) => {
    expectServerFailure("inference.failed");
    expectServerFailure("game.response.failed");
    await memberWithName(page, "r11");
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

      assert.equal(await instruction.inputValue(), next, "the response's end lost the draft");
      const send = pane.getByTestId("session-send");
      await waitFor("Send to accept the kept draft", () => send.isEnabled());
      await send.click();
      await pane.getByTestId("transcript-entry").filter({ hasText: CHAT }).waitFor();
      await waitIdle(pane);
      await waitForReviews(runId);
    } finally {
      await endRun(runId);
    }
  },
);
