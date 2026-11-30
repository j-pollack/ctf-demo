import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { Dialog, Page } from "playwright";
import { KEYWORDS, SLOW_WORDS } from "./agent-script";
import { journey, signIn, waitForAttribute } from "./browser";
import {
  endRun,
  instruct,
  memberWithName,
  runScripted,
  showRun,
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
const STOP_DELAY_MS = 1500;

const lineState = (page: Page) =>
  page.getByTestId("run-rack-count").getAttribute("data-state", { timeout: 500 });
const waitLine = (page: Page, state: string) =>
  waitForAttribute(page.getByTestId("run-rack-count"), "data-state", state);

// Whether the lease of a run's response is released, so its cut-off has been recorded.
const released = (runId: string) =>
  waitFor("the response's lease to be released", async () => {
    const { rowCount } = await pool().query(
      `SELECT 1 FROM ctf.agent_sessions WHERE game_id=$1 AND lease_until>now()`,
      [runId],
    );
    return rowCount === 0;
  });

// The last error event of a run: its text's mark and whether it names a reason.
const lastError = async (runId: string) =>
  (
    await pool().query<{ reason: string | null; resumable: boolean | null }>(
      `SELECT data->>'reason' AS reason, (data->>'resumable')::boolean AS resumable
       FROM ctf.events WHERE game_id=$1 AND data->>'kind'='error' ORDER BY id DESC LIMIT 1`,
      [runId],
    )
  ).rows[0];

const signedIn = async (page: Page) =>
  (await (await page.request.get("/api/auth/get-session")).json()) !== null;

// Records every dialog the page opens and answers it as the story says.
function dialogs(page: Page) {
  const seen: string[] = [];
  let answer: "accept" | "dismiss" = "accept";
  page.on("dialog", (dialog: Dialog) => {
    seen.push(dialog.type());
    void (answer === "accept" ? dialog.accept() : dialog.dismiss());
  });
  return {
    seen,
    answer: (next: "accept" | "dismiss") => (answer = next),
  };
}

journey(
  "C1: the rack's count line says responses stop with the page while this page streams, and only then",
  async ({ page, fresh }) => {
    const email = await memberWithName(page, "c1");
    const runId = await startRun(page);
    try {
      const pane = page.getByTestId("session-pane");
      await waitLine(page, "room");
      await instruct(pane, `${KEYWORDS.slow} please`);
      await waitLine(page, "working");

      // A second page of the account holds no stream of this response, so closing it stops nothing.
      const other = await fresh();
      await signIn(other, email, `/runs/${runId}`);
      await other.getByTestId("run-rack-count").waitFor();
      await waitTickets(other, ["working"]);
      assert.equal(await lineState(other), "room");
      assert.equal(await lineState(page), "working");

      await waitIdle(pane);
      await waitLine(page, "room");
      await pane.getByTestId("transcript-entry").filter({ hasText: LAST_WORD }).waitFor();
      await waitForReviews(runId);
    } finally {
      await endRun(runId);
    }
  },
);

journey(
  "C2: reloading while a response streams asks first, and an idle page reloads with no question",
  async ({ page, expectServerFailure, allowAbortedInference }) => {
    // Closing the page logs the aborted model call only on some runs.
    allowAbortedInference();
    expectServerFailure("game.response.failed");
    await memberWithName(page, "c2");
    const runId = await startRun(page);
    const asked = dialogs(page);
    try {
      const pane = page.getByTestId("session-pane");
      await page.reload();
      await pane.waitFor();
      assert.deepEqual(asked.seen, [], "an idle page asked before it unloaded");

      await instruct(pane, `${KEYWORDS.hold} please`);
      await waitLine(page, "working");
      // Staying leaves the response streaming.
      asked.answer("dismiss");
      void page.reload().catch(() => {});
      await waitFor("the page to ask", () => asked.seen.length === 1);
      assert.deepEqual(asked.seen, ["beforeunload"]);
      assert.equal(await lineState(page), "working", "staying stopped the response");

      // Leaving reloads, and the response was cut off with the page.
      asked.answer("accept");
      await page.reload();
      await pane.waitFor();
      assert.deepEqual(asked.seen, ["beforeunload", "beforeunload"]);
      await released(runId);
      assert.deepEqual(await lastError(runId), { reason: "disconnected", resumable: true });
      await waitForReviews(runId);
    } finally {
      await endRun(runId);
    }
  },
);

journey(
  "C3: Sign out asks first while this page streams: Stay keeps the response, and anyway ends it",
  async ({ page, expectServerFailure, allowAbortedInference }) => {
    // Closing the page logs the aborted model call only on some runs.
    allowAbortedInference();
    expectServerFailure("game.response.failed");
    const email = await memberWithName(page, "c3");
    const runId = await startRun(page);
    const asked = dialogs(page);
    try {
      const pane = page.getByTestId("session-pane");
      const signOut = async () => {
        await page.getByTestId("account-trigger").click();
        await page.getByTestId("account-sign-out").click();
      };
      await instruct(pane, `${KEYWORDS.slow} please`);
      await waitLine(page, "working");
      await signOut();
      const confirm = page.getByTestId("leave-confirm");
      await confirm.waitFor();
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        "leave-stay",
        "focus starts on Stay",
      );
      await page.getByTestId("leave-stay").click();
      await confirm.waitFor({ state: "detached" });
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
        "account-trigger",
        "focus did not return to the Account menu",
      );
      assert.ok(await signedIn(page), "Stay signed the player out");
      await pane.getByTestId("transcript-entry").filter({ hasText: LAST_WORD }).waitFor();
      await waitIdle(pane);

      // With nothing streaming, Sign out goes straight through.
      await waitLine(page, "room");
      await signOut();
      await waitFor("the sign-out", async () => !(await signedIn(page)));
      assert.equal(await confirm.count(), 0, "an idle page asked");

      // Streaming again: confirming ends the response and signs out.
      await signIn(page, email, `/runs/${runId}`);
      await instruct(pane, `${KEYWORDS.hold} please`);
      await waitLine(page, "working");
      await signOut();
      await confirm.waitFor();
      await page.getByTestId("leave-anyway").click();
      await waitFor("the sign-out", async () => !(await signedIn(page)));
      await released(runId);
      assert.deepEqual(await lastError(runId), { reason: "disconnected", resumable: true });
      assert.deepEqual(asked.seen, [], "the browser's own question came with the sign-out");
      await waitForReviews(runId);
    } finally {
      await endRun(runId);
    }
  },
);

journey(
  "C4: a response cut off by closing its page shows as stopped on another page, and sending clears it",
  async ({ page, fresh, expectServerFailure, allowAbortedInference }) => {
    expectServerFailure("game.response.failed");
    // Closing the page logs the aborted model call only on some runs.
    allowAbortedInference();
    const email = await memberWithName(page, "c4");
    const runs: string[] = [];
    try {
      runs.push(await startRun(page));
      await runScripted(page.getByTestId("session-pane"), "list");
      runs.push(await startRun(page, "run"));
      const [other, cut] = runs;
      await showRun(page, other);
      await waitTickets(page, ["waiting", "new"]);

      // Another page of the account sends to the newest run, then is closed with the response running.
      const closing = await fresh();
      await signIn(closing, email, "/play");
      await closing.getByTestId("run-ticket").first().waitFor();
      await instruct(closing.getByTestId("session-pane"), `${KEYWORDS.hold} please`);
      await waitLine(closing, "working");
      await waitFor("the response to run", async () => {
        const { rowCount } = await pool().query(
          `SELECT 1 FROM ctf.agent_sessions WHERE game_id=$1 AND lease_until>now()`,
          [cut],
        );
        return rowCount === 1;
      });
      await closing.close();

      // This page has two runs open, so it re-reads them every 10 seconds and sees the cut-off.
      const stopped = await ticketOf(page, cut);
      await waitFor(
        "the ticket to show the cut-off",
        async () => (await stopped.getAttribute("data-state")) === "disconnected",
        30_000,
      );
      assert.equal(await (await ticketOf(page, other)).getAttribute("data-state"), "waiting");
      assert.deepEqual(await lastError(cut), { reason: "disconnected", resumable: true });

      // Sending to the run clears it.
      await showRun(page, cut);
      await instruct(page.getByTestId("session-pane"), `${KEYWORDS.chat} please`);
      await waitIdle(page.getByTestId("session-pane"));
      await waitForAttribute(await ticketOf(page, cut), "data-state", "waiting");
      for (const run of runs) await waitForReviews(run);
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);

journey(
  "C4b: Stop on the page that sent the instruction leaves its ticket waiting, not stopped",
  async ({ page, expectServerFailure }) => {
    expectServerFailure("inference.failed");
    expectServerFailure("game.response.failed");
    await memberWithName(page, "c4b");
    const runId = await startRun(page);
    try {
      const pane = page.getByTestId("session-pane");
      // A slow Stop request: the page must not close its stream before the server has it.
      await page.route(
        (url) => url.pathname.endsWith("/stop"),
        async (route) => {
          await sleep(STOP_DELAY_MS);
          await route.continue();
        },
      );
      await instruct(pane, `${KEYWORDS.hold} please`);
      await waitLine(page, "working");
      await pane.getByTestId("session-stop").click();
      await waitForAttribute(
        pane.getByTestId("transcript-entry").last(),
        "data-state",
        "resumable",
      );
      await waitIdle(pane);
      await released(runId);
      assert.deepEqual(await lastError(runId), { reason: null, resumable: true });
      // A read of the server's own answer, not the page's memory.
      await page.reload();
      await waitTickets(page, ["waiting"]);
      await waitForReviews(runId);
    } finally {
      await endRun(runId);
    }
  },
);

journey(
  "C3b: the Sign out question closes when the stream ends under it, and does not return on the next send",
  async ({ page, expectServerFailure }) => {
    expectServerFailure("inference.failed");
    expectServerFailure("game.response.failed");
    await memberWithName(page, "c3b");
    const runId = await startRun(page);
    try {
      const pane = page.getByTestId("session-pane");
      await instruct(pane, `${KEYWORDS.slow} please`);
      await waitLine(page, "working");
      await page.getByTestId("account-trigger").click();
      await page.getByTestId("account-sign-out").click();
      const confirm = page.getByTestId("leave-confirm");
      await confirm.waitFor();

      // The response finishes while the question is open.
      await waitFor("the response to end", async () => (await lineState(page)) === "room", 30_000);
      await confirm.waitFor({ state: "detached" });
      assert.ok(await signedIn(page), "the player was signed out");

      // Streaming again must not bring the question back.
      await instruct(pane, `${KEYWORDS.hold} please`);
      await waitLine(page, "working");
      await page.waitForTimeout(500);
      assert.equal(await confirm.count(), 0, "the question came back by itself");
      await pane.getByTestId("session-stop").click();
      await waitIdle(pane);
      await waitForReviews(runId);
    } finally {
      await endRun(runId);
    }
  },
);

journey(
  "C4c: a Stop request that fails or hangs still ends the page's stream",
  async ({ page, expectServerFailure, allowAbortedInference }) => {
    // Each cut-off response logs once: the failed Stop and the hung one.
    expectServerFailure("game.response.failed");
    expectServerFailure("game.response.failed");
    allowAbortedInference();
    await memberWithName(page, "c4c");
    const runId = await startRun(page);
    try {
      const pane = page.getByTestId("session-pane");
      let mode: "fail" | "hang" = "fail";
      await page.route(
        (url) => url.pathname.endsWith("/stop"),
        (route) => (mode === "fail" ? route.abort("aborted") : undefined),
      );
      for (const next of ["fail", "hang"] as const) {
        mode = next;
        await instruct(pane, `${KEYWORDS.hold} please`);
        await waitLine(page, "working");
        await pane.getByTestId("session-stop").click();
        // A hung request gives up after its own time limit, and the stream closes with it.
        await waitFor(
          `the stream to end after a ${next} Stop`,
          async () => (await lineState(page)) === "room",
          20_000,
        );
        await released(runId);
      }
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
