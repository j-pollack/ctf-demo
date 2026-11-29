import assert from "node:assert/strict";
import type { Page } from "playwright";
import { AFTER_TOOL_TEXT, KEYWORDS } from "./agent-script";
import { journey, waitForAttribute } from "./browser";
import {
  endRun,
  endShownRun,
  instruct,
  memberWithName,
  runScripted,
  runStatus,
  startRun,
  waitFor,
  waitForReviews,
  waitIdle,
} from "./run";
import { baseUrl, pool } from "./stack";

const commandStatuses = async (runId: string) =>
  (
    await pool().query<{ status: string }>(
      `SELECT status FROM ctf.sprite_operations WHERE game_id=$1 AND kind='command'`,
      [runId],
    )
  ).rows.map((row) => row.status);

// The long command runs for 15 seconds on its own, then the agent's follow-up ends the response.
// A response that was aborted instead leaves an error event, which the run must not hold.
const finishedResponses = async (runId: string) => {
  const { rows } = await pool().query<{ finished: number; errors: number }>(
    `SELECT count(*) FILTER (WHERE data->>'kind'='agent' AND data->>'text'=$2)::int AS finished,
            count(*) FILTER (WHERE data->>'kind'='error')::int AS errors
     FROM ctf.events WHERE game_id=$1`,
    [runId, AFTER_TOOL_TEXT],
  );
  return rows[0];
};

const startLongResponse = async (page: Page, runId: string, running: number) => {
  await instruct(page.getByTestId("session-pane"), `${KEYWORDS.long} please`);
  await waitFor("the long command to run", async () => {
    const statuses = await commandStatuses(runId);
    return statuses.filter((status) => status === "running").length >= running;
  });
};

journey(
  "R13: runs stay open together, a switch or a start leaves a response running, and End run frees a place",
  async ({ page }) => {
    await memberWithName(page, "r13");
    const pane = page.getByTestId("session-pane");
    const tabs = page.getByTestId("run-switcher-tab");
    const newRun = page.getByTestId("run-new");
    const waitForTabs = (count: number) =>
      waitFor(`${count} open runs in the switcher`, async () => (await tabs.count()) === count);
    const runs: string[] = [];
    try {
      runs.push(await startRun(page));
      const [first] = runs;
      await runScripted(pane, "list");
      assert.equal(await page.getByTestId("run-switcher").count(), 0, "one open run, no switcher");
      assert.equal(await page.getByTestId("run-end").isEnabled(), true);

      // U1: New run from a used run opens a second run, and the first stays open.
      runs.push(await startRun(page, "run"));
      const second = runs[1];
      await waitForTabs(2);
      assert.equal(await runStatus(first), "active");
      assert.equal(await runStatus(second), "active");
      // U3: the second run has had no instruction, so New run is disabled and says why.
      await waitForAttribute(newRun, "data-state", "unused");
      assert.equal(await newRun.isDisabled(), true);

      // U2: a response in the second run goes on while the first is on screen.
      await startLongResponse(page, second, 1);
      await tabs.nth(0).click();
      await page.waitForURL(`**/runs/${first}`);
      await waitForAttribute(tabs.nth(0), "aria-current", "true");
      await waitForAttribute(tabs.nth(1), "data-state", "responding");

      // U2b: New run while the second run responds does not stop that response.
      runs.push(await startRun(page, "run"));
      const third = runs[2];
      await waitForTabs(3);
      await waitForAttribute(tabs.nth(1), "data-state", "responding");
      await runScripted(pane, "list");
      // U3: three used runs are open, which is the limit.
      await waitForAttribute(newRun, "data-state", "cap");
      assert.equal(await newRun.isDisabled(), true);
      await waitFor("the second run's response to finish", async () => {
        const { finished, errors } = await finishedResponses(second);
        assert.equal(errors, 0, "the response was cut off");
        return finished === 1;
      });
      await waitForAttribute(tabs.nth(1), "data-state", "idle");

      // U2: its events show when the player switches back.
      await tabs.nth(1).click();
      await page.waitForURL(`**/runs/${second}`);
      await pane.getByTestId("transcript-entry").filter({ hasText: AFTER_TOOL_TEXT }).waitFor();
      await waitIdle(pane);

      // U2b: ending the run on screen does not stop a response in another open run, and U4: End
      // run frees a place.
      await startLongResponse(page, second, 1);
      await tabs.nth(0).click();
      await page.waitForURL(`**/runs/${first}`);
      await endShownRun(page);
      assert.equal(await runStatus(first), "ended");
      await waitForTabs(2);
      await waitForAttribute(newRun, "data-state", "ready");
      await waitFor("the second run's response to finish", async () => {
        const { finished, errors } = await finishedResponses(second);
        assert.equal(errors, 0, "the response was cut off");
        return finished === 2;
      });
      assert.equal(await runStatus(second), "active");
      assert.equal(await runStatus(third), "active");

      // Play opens the newest open run, not the ended one on screen.
      await page.getByTestId("nav-play").click();
      await page.waitForURL("**/play");
      await waitForAttribute(tabs.nth(1), "aria-current", "true");
      assert.equal(await tabs.count(), 2);

      // With one run left open, the ended run on screen still shows the way to it.
      await tabs.nth(0).click();
      await page.waitForURL(`**/runs/${second}`);
      await waitIdle(pane);
      await endShownRun(page);
      await waitForTabs(1);
      await tabs.nth(0).click();
      await page.waitForURL(`**/runs/${third}`);
      // The last open run is on screen, so there is nothing left to switch between.
      await waitForTabs(0);
      for (const run of runs) await waitForReviews(run);
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);

journey("R14: the open runs are read again at most every 10 seconds", async ({ page }) => {
  await memberWithName(page, "r14");
  const runs: string[] = [];
  try {
    runs.push(await startRun(page));
    await runScripted(page.getByTestId("session-pane"), "list");
    runs.push(await startRun(page, "run"));
    await page.getByTestId("run-switcher-tab").nth(1).waitFor();
    // The run on screen polls every 3 seconds, and each poll used to read the open runs too.
    let reads = 0;
    page.on("request", (request) => {
      if (request.method() === "GET" && new URL(request.url()).pathname === "/api/games") reads++;
    });
    await new Promise((resolve) => setTimeout(resolve, 12_500));
    assert.ok(reads >= 1, "two open runs stay current");
    assert.ok(reads <= 2, `${reads} reads of the open runs in 12.5 seconds`);
  } finally {
    for (const run of runs) await endRun(run);
  }
});

journey(
  "R15: a response whose run was left before its headers arrived is still read to its end",
  async ({ page, expectFailure }) => {
    await memberWithName(page, "r15");
    const pane = page.getByTestId("session-pane");
    const tabs = page.getByTestId("run-switcher-tab");
    const runs: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    try {
      runs.push(await startRun(page));
      await runScripted(pane, "list");
      runs.push(await startRun(page, "run"));
      const [first, second] = runs;
      expectFailure(409, `/api/games/${second}/prompt`);
      await page.getByTestId("run-switcher-tab").nth(1).waitFor();
      const { rows } = await pool().query(
        `SELECT id FROM ctf.agent_sessions WHERE game_id=$1 AND ordinal=1`,
        [second],
      );
      const sessionId = rows[0].id as string;

      // The page's own instruction is held before the app answers it.
      const prompt = `${KEYWORDS.chat} please`;
      await page.route(
        (url) => url.pathname === `/api/games/${second}/prompt`,
        async (route) => {
          held = true;
          await gate;
          await route.continue();
        },
      );
      await instruct(pane, prompt);
      await waitFor("the instruction to be held", () => held);
      // Another response takes the session first, so the app refuses the held instruction.
      const taken = page.request
        .post(`/api/games/${second}/prompt`, {
          headers: { Origin: baseUrl },
          data: { prompt: `${KEYWORDS.long} please`, sessionId },
          // The call returns when the long command's response ends.
          timeout: 60_000,
        })
        .then((response) => response.status());
      taken.catch(() => {});
      await waitFor("the other response to hold the session", async () => {
        const { rowCount } = await pool().query(
          `SELECT 1 FROM ctf.agent_sessions WHERE game_id=$1 AND lease_until>now()`,
          [second],
        );
        return !!rowCount;
      });

      // Leave the run before the held instruction's headers arrive.
      await tabs.nth(0).click();
      await page.waitForURL(`**/runs/${first}`);
      const answered = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === `/api/games/${second}/prompt`,
      );
      release();
      assert.equal((await answered).status(), 409);

      // The refusal was recorded for the run left behind: its draft comes back, with no echo.
      await tabs.nth(1).click();
      await page.waitForURL(`**/runs/${second}`);
      const instruction = pane.getByTestId("session-instruction");
      await waitFor("the refused instruction to return to the field", async () =>
        (await instruction.inputValue()).includes(prompt),
      );
      assert.equal(
        await pane.getByTestId("transcript-entry").filter({ hasText: prompt }).count(),
        0,
        "the refused instruction left no entry",
      );
      assert.equal(await taken, 200);
      await waitIdle(pane);
      for (const run of runs) await waitForReviews(run);
    } finally {
      release();
      for (const run of runs) await endRun(run);
    }
  },
);
