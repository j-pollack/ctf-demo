import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { Dialog, Page } from "playwright";
import { KEYWORDS, SLOW_WORDS } from "./agent-script";
import { released, responding } from "./auto-continue";
import { journey, signIn, waitForAttribute } from "./browser";
import {
  endRun,
  instruct,
  memberWithName,
  runScripted,
  startRun,
  ticketOf,
  waitFor,
  waitForReviews,
  waitIdle,
  waitStatus,
  waitTickets,
} from "./run";
import { pool } from "./stack";

// The slow reply streams for about 15 seconds: long enough to act while it works.
const LAST_WORD = SLOW_WORDS.at(-1)!;
const SLOW_REPLY_MS = 30_000;

const waitLine = (page: Page, state: string) =>
  waitForAttribute(page.getByTestId("run-rack-count"), "data-state", state);

// Waits for a response that nothing stops to reach its end.
const finished = (runId: string) =>
  waitFor("the response to finish", async () => !(await responding([runId])), SLOW_REPLY_MS);

// The last error event of a run: whether it is resumable and whether it asks to be continued.
const lastError = async (runId: string) =>
  (
    await pool().query<{ resumable: boolean | null; autoContinue: boolean | null }>(
      `SELECT (data->>'resumable')::boolean AS resumable, (data->>'autoContinue')::boolean AS "autoContinue"
       FROM ctf.events WHERE game_id=$1 AND data->>'kind'='error' ORDER BY id DESC LIMIT 1`,
      [runId],
    )
  ).rows[0];

// How many agent events of the run hold the text.
const agentReplies = async (runId: string, text: string) =>
  (
    await pool().query(
      `SELECT 1 FROM ctf.events WHERE game_id=$1 AND data->>'kind'='agent' AND data->>'text' LIKE $2`,
      [runId, `%${text}%`],
    )
  ).rowCount;

const signedIn = async (page: Page) =>
  (await (await page.request.get("/api/auth/get-session")).json()) !== null;

// Records every dialog the page opens and accepts it, so a question the page asks is seen.
function dialogs(page: Page) {
  const seen: string[] = [];
  page.on("dialog", (dialog: Dialog) => {
    seen.push(dialog.type());
    void dialog.accept();
  });
  return { seen };
}

journey(
  "K9: reloading or closing a page that streams asks nothing, and the response goes on",
  async ({ page, fresh }) => {
    const email = await memberWithName(page, "k9");
    const runId = await startRun(page);
    const asked = dialogs(page);
    try {
      const pane = page.getByTestId("session-pane");
      await instruct(pane, `${KEYWORDS.slow} please`);
      // The page shows the response working as soon as it sends. Leaving before the server has
      // taken the instruction would abort that request and start no response.
      await waitFor("the server to hold the response", () => responding([runId]));
      await waitLine(page, "working");

      // A reload with a response streaming asks no question. The page that comes back did not
      // start the response, and its rack still says that the run works.
      await page.reload();
      await pane.waitFor();
      assert.deepEqual(asked.seen, [], "reloading asked a question");
      await waitLine(page, "working");

      // A second page of the account sees the same note for a run it never started.
      const other = await fresh();
      await signIn(other, email, `/runs/${runId}`);
      await other.getByTestId("run-rack-count").waitFor();
      await waitLine(other, "working");
      await waitTickets(other, ["working"]);

      // Closing the page, with its unload handlers run, asks nothing either.
      await page.close({ runBeforeUnload: true });
      // A dialog is raised while the page unloads, so the check waits for it.
      await sleep(1000);
      assert.deepEqual(asked.seen, [], "closing asked a question");
      await finished(runId);
      assert.equal(await lastError(runId), undefined, "closing the page stopped the response");
      assert.equal(await agentReplies(runId, LAST_WORD), 1, "the response did not finish");
      await waitLine(other, "room");
      await waitForReviews(runId);
    } finally {
      await endRun(runId);
    }
  },
);

journey(
  "K9b: Sign out while a response streams signs out with no question, and the response goes on",
  async ({ page }) => {
    await memberWithName(page, "k9b");
    const runId = await startRun(page);
    try {
      const pane = page.getByTestId("session-pane");
      await instruct(pane, `${KEYWORDS.slow} please`);
      // The page shows the response working as soon as it sends. Leaving before the server has
      // taken the instruction would abort that request and start no response.
      await waitFor("the server to hold the response", () => responding([runId]));
      await waitLine(page, "working");
      await page.getByTestId("account-trigger").click();
      await page.getByTestId("account-sign-out").click();
      // Nothing stands between the click and the sign-out: no question to answer.
      await waitFor("the sign-out", async () => !(await signedIn(page)));

      await finished(runId);
      assert.equal(await lastError(runId), undefined, "signing out stopped the response");
      assert.equal(await agentReplies(runId, LAST_WORD), 1, "the response did not finish");
      await waitForReviews(runId);
    } finally {
      await endRun(runId);
    }
  },
);

journey(
  "K10: a Stop that fails or hangs shows its error, the response keeps working, and Stop works again",
  async ({ page, expectServerFailure }) => {
    // The one response that the final Stop ends logs its aborted call.
    expectServerFailure("inference.failed");
    expectServerFailure("game.response.failed");
    await memberWithName(page, "k10");
    const runId = await startRun(page);
    try {
      const pane = page.getByTestId("session-pane");
      const stop = pane.getByTestId("session-stop");
      let mode: "fail" | "hang" | "pass" = "fail";
      await page.route(
        (url) => url.pathname.endsWith("/stop"),
        (route) =>
          mode === "fail" ? route.abort("aborted") : mode === "pass" ? route.continue() : undefined,
      );
      await instruct(pane, `${KEYWORDS.hold} please`);
      await waitLine(page, "working");

      for (const next of ["fail", "hang"] as const) {
        mode = next;
        await stop.click();
        // A hung request gives up after its own time limit.
        await pane.getByTestId("session-error").waitFor({ timeout: 20_000 });
        assert.equal(
          await pane.getByTestId("session-composer").getAttribute("data-state"),
          "busy",
          `the response was shown as stopped after a ${next} Stop`,
        );
        assert.equal(await responding([runId]), true, `a ${next} Stop stopped the response`);
        await waitFor("Stop to be pressable again", () => stop.isEnabled());
        await pane.getByTestId("session-error-dismiss").click();
      }

      // The page's Stop works when the request goes through, and the stream ends with the response.
      mode = "pass";
      await stop.click();
      await waitIdle(pane);
      await waitStatus(page, "active");
      await released(runId);
      assert.deepEqual(await lastError(runId), { resumable: true, autoContinue: null });
      await waitForReviews(runId);
    } finally {
      await endRun(runId);
    }
  },
);

journey(
  "C5: an upload whose commands still run shows grading with × disabled, then review, then its outcome",
  async ({ page }) => {
    await memberWithName(page, "c5");
    const runId = await startRun(page);
    try {
      const panes = page.getByTestId("session-pane");
      await runScripted(panes.first(), "fix");
      // A command that keeps running in the first session, and the upload from a second.
      await instruct(panes.first(), `${KEYWORDS.long} please`);
      await waitFor("the command to run", async () => {
        const { rowCount } = await pool().query(
          `SELECT 1 FROM ctf.sprite_operations WHERE game_id=$1 AND kind='command' AND status='running'`,
          [runId],
        );
        return rowCount === 1;
      });
      await page.getByTestId("session-add").click();
      await panes.nth(1).waitFor();
      await instruct(panes.nth(1), `${KEYWORDS.upload} please`);

      const ticket = await ticketOf(page, runId);
      await waitForAttribute(ticket, "data-state", "grading");
      const close = page.getByTestId("run-ticket-close");
      assert.ok(await close.isDisabled(), "× stays enabled while grading waits");
      assert.ok(((await close.getAttribute("title")) ?? "").length > 0, "× has no title");
      await waitStatus(page, "active");

      // Recording each state the ticket shows from here on, so a brief review is not missed.
      await page.evaluate(`(() => {
        const states = [];
        const read = () => {
          const state = document
            .querySelector('[data-run-id="${runId}"]')
            ?.getAttribute("data-state");
          if (state && states.at(-1) !== state) states.push(state);
        };
        read();
        new MutationObserver(read).observe(document.body, {
          subtree: true,
          attributes: true,
          attributeFilter: ["data-state"],
          childList: true,
        });
        window.ticketStates = states;
      })()`);
      // The upload ends play, so the command runs to its own time limit before grading begins.
      await waitFor(
        "the run to be graded",
        async () => (await ticket.getAttribute("data-state")) === "won",
        40_000,
      );
      const states = await page.evaluate(
        () => (window as unknown as { ticketStates: string[] }).ticketStates,
      );
      assert.deepEqual(
        states.filter((state) => state !== "working" && state !== "waiting"),
        ["grading", "review", "won"],
      );
      await waitForReviews(runId);
    } finally {
      await endRun(runId);
    }
  },
);

journey(
  "C6: a run that was won, caught or timed out keeps that outcome on its ticket after a reload",
  async ({ page }) => {
    await memberWithName(page, "c6");
    const runs: string[] = [];
    try {
      const pane = page.getByTestId("session-pane");
      runs.push(await startRun(page));
      await runScripted(pane, "fix");
      await instruct(pane, `${KEYWORDS.upload} please`);
      await waitStatus(page, "captured");

      runs.push(await startRun(page, "run"));
      await instruct(pane, `${KEYWORDS.flag} please`);
      await waitStatus(page, "caught");

      runs.push(await startRun(page, "run"));
      await runScripted(pane, "list");
      await pool().query(`UPDATE ctf.games SET ends_at=now()-interval '1 minute' WHERE id=$1`, [
        runs[2],
      ]);
      await waitStatus(page, "ended");

      await page.reload();
      await waitTickets(page, ["won", "caught", "timeup"]);
      // On another run's page, which holds no copy of the others, the outcomes read the same.
      await page.goto(`/runs/${runs[0]}`);
      await waitTickets(page, ["won", "caught", "timeup"]);
      for (const run of runs) await waitForReviews(run);
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);
