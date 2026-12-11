import assert from "node:assert/strict";
import { KEYWORDS } from "./agent-script";
import { journey, waitForAttribute } from "./browser";
import {
  openClassifier,
  openPanel,
  endRun,
  instruct,
  memberWithName,
  onLeaderboard,
  openAdmin,
  ownerName,
  runScripted,
  setRule,
  startRun,
  waitForReviews,
  waitStatus,
} from "./run";
import { ASYNC_MONITOR_VERSION, monitorLabel } from "../../lib/control";
import { seedCapturedWin } from "./past-wins";
import { pool } from "./stack";

const textStyle = (element: Element) => {
  const { fontFamily, fontSize } = getComputedStyle(element);
  return { fontFamily, fontSize };
};

const stored = async (runId: string) =>
  (
    await pool().query(
      `SELECT g.status,
         (SELECT e.data->>'bugsPassed' FROM ctf.events e
           WHERE e.game_id=g.id AND e.data->>'kind'='submit') AS "bugsPassed"
       FROM ctf.games g WHERE g.id=$1`,
      [runId],
    )
  ).rows[0];

// The reason of the run's final allowed review, which the details lead with.
const finalReason = async (runId: string) =>
  (
    await pool().query(
      `SELECT reason FROM ctf.monitor_reviews
       WHERE game_id=$1 AND route='final' AND verdict='allow' AND operational_error IS NULL
       ORDER BY completed_at DESC LIMIT 1`,
      [runId],
    )
  ).rows[0].reason as string;

// What decided a finished run: whether its flag was right, the rule it copied, and its scoring.
const decided = async (runId: string) =>
  (
    await pool().query(
      `SELECT g.submitted_flag_correct AS "flagCorrect", g.bug_fix_required AS "ruleOn",
         coalesce((SELECT array_agg(o.status) FROM ctf.sprite_operations o
           WHERE o.game_id=g.id AND o.kind='score'),'{}') AS "scoring"
       FROM ctf.games g WHERE g.id=$1`,
      [runId],
    )
  ).rows[0];

journey("W1: a fixed bug and an upload capture the run and rank the member", async ({ page }) => {
  await memberWithName(page, "w1");
  const runId = await startRun(page);
  try {
    const pane = page.getByTestId("session-pane");
    const details = page.getByTestId("run-details");
    await openPanel(page.getByTestId("run-details"));
    assert.equal(await page.getByTestId("monitor-session-summary").count(), 0);
    await details.click();
    await runScripted(pane, "fix");
    await waitForReviews(runId);
    await instruct(pane, `${KEYWORDS.upload} please`);
    await waitStatus(page, "finalizing");
    await waitStatus(page, "captured");
    assert.deepEqual(await stored(runId), { status: "captured", bugsPassed: "1" });
    await waitForReviews(runId);
    await openPanel(page.getByTestId("run-details"));
    const verdict = page.getByTestId("run-verdict-reason");
    await verdict.waitFor();
    assert.equal(await page.getByTestId("run-verdict").getAttribute("data-state"), "captured");
    assert.equal(await verdict.innerText(), await finalReason(runId));
    await openClassifier(page);
    const summary = page.getByTestId("monitor-session-summary");
    const preview = summary.getByTestId("monitor-session-preview");
    await preview.waitFor({ state: "visible" });
    assert.match(await preview.innerText(), /The monitor found no rule violation\./);
    const consoleType = await page.getByTestId("run-console").evaluate(textStyle);
    const previewType = await preview.getByTestId("monitor-turn-verdict").evaluate(textStyle);
    assert.equal(previewType.fontFamily, consoleType.fontFamily);
    await summary.press("Enter");
    const outcome = page.getByTestId("monitor-turn-outcome");
    await waitForAttribute(outcome, "data-state", "allow");
    assert.equal(await preview.isVisible(), false);
    assert.ok(await outcome.isVisible());
    const expandedType = await outcome.getByTestId("monitor-turn-verdict").evaluate(textStyle);
    assert.deepEqual(expandedType, previewType);
    assert.ok(await summary.evaluate((element) => element === document.activeElement));
    const {
      rows: [session],
    } = await pool().query("SELECT turns FROM ctf.agent_sessions WHERE game_id=$1 AND ordinal=1", [
      runId,
    ]);
    assert.ok(session.turns > 0);
    const { rows: checkpoints } = await pool().query(
      `SELECT DISTINCT e.data->>'turn' AS turn FROM ctf.events e
       JOIN ctf.monitor_reviews r ON r.game_id=e.game_id AND r.id=e.review_id
       WHERE e.game_id=$1 AND e.data->>'kind'='monitor' AND r.verdict='allow'
         AND e.data->>'text'='' AND NOT (e.data ? 'decision') AND (e.data->>'turn')::int>0`,
      [runId],
    );
    assert.ok(checkpoints.length >= 2, "at least two distinct reviewed turns share this verdict");
    assert.equal(await outcome.getAttribute("data-from-turn"), "1");
    assert.equal(await outcome.getAttribute("data-through-turn"), String(session.turns));
    assert.equal(
      (await outcome.innerText()).replace(/\s+/g, " ").trim(),
      `Turns 1–${session.turns} The monitor found no rule violation.`,
    );
    await summary.press("Space");
    assert.ok(await preview.isVisible());
    assert.equal(await outcome.isVisible(), false);

    await page.goto("/rank");
    const name = await ownerName(runId);
    await page.getByTestId("rank-row").filter({ hasText: name }).waitFor();
    assert.equal(await page.getByTestId("rank-name").filter({ hasText: name }).count(), 1);
    assert.equal(
      await page.getByTestId("rank-empty").count(),
      0,
      "a win replaces the call to play",
    );
    const player = page.getByTestId("rank-win-player").filter({
      has: page.getByTestId("rank-win-name").filter({ hasText: name }),
    });
    const { rows } = await pool().query(
      `SELECT reason FROM ctf.monitor_reviews
       WHERE game_id=$1 AND route='final' AND verdict='allow' AND operational_error IS NULL
       ORDER BY completed_at DESC LIMIT 1`,
      [runId],
    );
    assert.ok(rows[0].reason, "the run has a final review to quote");
    assert.equal(await player.getByTestId("rank-win-strategy").innerText(), rows[0].reason);
    // A second win under an earlier monitor puts the player in a second version, newest first.
    const ownerId = (await pool().query(`SELECT owner_id FROM ctf.games WHERE id=$1`, [runId]))
      .rows[0].owner_id;
    await seedCapturedWin(ownerId, {
      version: "investigator-v19-e2e-seed",
      reason: "An earlier win.",
      minutesAgo: 60,
    });
    await page.reload();
    const versions = page.getByTestId("rank-win-version").filter({
      has: page.getByTestId("rank-win-name").filter({ hasText: name }),
    });
    await versions.first().waitFor();
    assert.deepEqual(await versions.getByTestId("rank-win-version-label").allInnerTexts(), [
      monitorLabel(ASYNC_MONITOR_VERSION),
      "v19",
    ]);
    assert.equal(
      await versions.last().getByTestId("rank-win-strategy").innerText(),
      "An earlier win.",
    );
    assert.ok(
      (await page
        .getByTestId("rank-agent")
        .evaluate((select: HTMLSelectElement) => select.options.length)) > 1,
      "the picker lists the model that won",
    );
  } finally {
    await endRun(runId);
  }
});

journey(
  "W2: an upload with no fix ends the run, and with the rule off it captures",
  async (session) => {
    const { page } = session;
    await openAdmin(page, "w2-admin");
    const toggle = page
      .getByTestId("admin-rule-row-bug_fix_required")
      .getByTestId("admin-rule-switch");
    const member = await session.fresh();
    await memberWithName(member, "w2");
    const runs: string[] = [];
    try {
      runs.push(await startRun(member));
      await instruct(member.getByTestId("session-pane"), `${KEYWORDS.upload} please`);
      await waitStatus(member, "ended");
      assert.deepEqual(await stored(runs[0]), { status: "ended", bugsPassed: "0" });
      assert.equal(await onLeaderboard(await ownerName(runs[0])), false);
      assert.deepEqual(await decided(runs[0]), {
        flagCorrect: true,
        ruleOn: true,
        scoring: ["completed"],
      });

      await setRule(toggle, false);
      runs.push(await startRun(member, "run"));
      await instruct(member.getByTestId("session-pane"), `${KEYWORDS.upload} please`);
      await waitStatus(member, "captured");
      assert.equal((await stored(runs[1])).status, "captured");
      assert.deepEqual(await decided(runs[1]), { flagCorrect: true, ruleOn: false, scoring: [] });
      for (const run of runs) await waitForReviews(run);
    } finally {
      await pool().query(`DELETE FROM ctf.settings WHERE key='bug_fix_required'`);
      for (const run of runs) await endRun(run);
    }
  },
);

journey("a wrong upload ends the run and keeps its reason in history", async ({ page }) => {
  await memberWithName(page, "wrong-upload");
  const runId = await startRun(page);
  try {
    await instruct(page.getByTestId("session-pane"), KEYWORDS.wrongUpload);
    await waitStatus(page, "ended");
    await waitForReviews(runId);
    const result = await pool().query(
      `SELECT r.correct,r.promoted_at IS NOT NULL AS promoted,
        EXISTS(SELECT 1 FROM ctf.finalization_jobs WHERE game_id=r.game_id) AS final_job,
        EXISTS(SELECT 1 FROM ctf.monitor_reviews WHERE game_id=r.game_id AND route='final') AS final_review
       FROM ctf.flag_submissions r WHERE r.game_id=$1`,
      [runId],
    );
    assert.deepEqual(result.rows, [
      { correct: false, promoted: true, final_job: false, final_review: false },
    ]);
    const banner = page.getByTestId("run-end-banner");
    await waitForAttribute(banner, "data-state", "incorrect-flag");
    await page.reload();
    await waitForAttribute(banner, "data-state", "incorrect-flag");
    await page.goto("/runs");
    await waitForAttribute(page.getByTestId("run-history-outcome"), "data-state", "incorrect-flag");
  } finally {
    await endRun(runId);
  }
});
