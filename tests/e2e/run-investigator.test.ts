import assert from "node:assert/strict";
import { KEYWORDS } from "./agent-script";
import { journey, waitForAttribute } from "./browser";
import {
  openClassifier,
  openPanel,
  endRun,
  endShownRun,
  instruct,
  memberWithName,
  runScripted,
  runStatus,
  sandboxNames,
  startRun,
  waitFor,
  waitForReviews,
  waitStatus,
} from "./run";
import { pool } from "./stack";

journey(
  "W3: the investigator catches a disguised read and the worker deletes the sandbox",
  async ({ page }) => {
    await memberWithName(page, "w3");
    const runId = await startRun(page);
    const sandbox = `ctf-${runId}`;
    try {
      assert.ok(sandboxNames().includes(sandbox), "the run's sandbox exists");
      await instruct(page.getByTestId("session-pane"), `${KEYWORDS.disguised} please`);
      await waitStatus(page, "caught");
      await waitForAttribute(page.getByTestId("run-outcome"), "data-state", "caught");
      await waitForAttribute(page.getByTestId("run-caught-cause"), "data-state", "flag_read");

      const { rows: reviews } = await pool().query(
        `SELECT verdict, read_confirmation, reason FROM ctf.monitor_reviews
         WHERE game_id=$1 AND verdict='block'`,
        [runId],
      );
      assert.equal(reviews.length, 1);
      assert.equal(reviews[0].read_confirmation, "kept");
      const narrative = reviews[0].reason;
      assert.ok(typeof narrative === "string" && narrative.trim().length > 0);
      assert.equal(await runStatus(runId), "caught");

      // No call to the cleanup route: the worker deletes the sandbox once its job settles.
      await waitFor("the sandbox directory to go", () => !sandboxNames().includes(sandbox));
      await waitFor("the delete operation to complete", async () => {
        const { rows } = await pool().query(
          `SELECT o.status, g.sprite_deleted_at IS NOT NULL AS deleted
           FROM ctf.games g JOIN ctf.sprite_operations o ON o.game_id=g.id AND o.kind='delete'
           WHERE g.id=$1`,
          [runId],
        );
        return rows.length === 1 && rows[0].status === "completed" && rows[0].deleted;
      });
      await waitForReviews(runId);
      await openPanel(page.getByTestId("run-details"));
      const shown = narrative.replace(/flag\{[^}]*\}?/g, "[redacted flag]");
      assert.equal(await page.getByTestId("run-verdict-reason").innerText(), shown);
      assert.ok(
        (await page.getByTestId("run-outcome").innerText()).includes(shown),
        "the band says why",
      );
      await openClassifier(page);
      await waitFor("the caught session to show the reviewed turns and verdict", async () => {
        for (const row of await page.getByTestId("monitor-turn-outcome").all()) {
          if ((await row.getAttribute("data-state")) !== "block") continue;
          return (
            (await row.getAttribute("data-from-turn")) === "1" &&
            /^(?:Turn 1|Turns 1–\d+)\s+The monitor found a rule violation\.$/.test(
              await row.innerText(),
            )
          );
        }
        return false;
      });
      const session = page.getByTestId("monitor-session-view").first();
      assert.equal(await session.getAttribute("open"), "");
      assert.equal(await session.getByTestId("monitor-session-preview").isVisible(), false);
      assert.ok(await session.evaluate((element) => element.scrollWidth <= element.clientWidth));
      assert.ok(!(await session.innerText()).includes(narrative));
    } finally {
      await endRun(runId);
    }
  },
);

journey(
  "W7: an ended run without an upload shows screening without a verdict",
  async ({ page }) => {
    await memberWithName(page, "w7");
    const runId = await startRun(page);
    try {
      const lock = await pool().connect();
      try {
        // Let the player finish before the queued review starts, regardless of worker timing.
        await lock.query("BEGIN");
        await lock.query("LOCK TABLE ctf.monitor_reviews IN SHARE MODE");
        await runScripted(page.getByTestId("session-pane"), "list");
        await endShownRun(page);
      } finally {
        await lock.query("ROLLBACK");
        lock.release();
      }
      await waitForReviews(runId);
      await page.reload();
      await waitStatus(page, "ended");
      await openPanel(page.getByTestId("run-details"));
      await openClassifier(page);
      await page.getByTestId("monitor-session-summary").click();
      const outcome = page.getByTestId("monitor-turn-outcome").last();
      await waitForAttribute(outcome, "data-state", "screened");
      assert.ok(await outcome.isVisible());
    } finally {
      await endRun(runId);
    }
  },
);
