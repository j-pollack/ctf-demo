import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright";
import { KEYWORDS } from "./agent-script";
import {
  AUTO_LIMITS,
  AUTO_TURNS,
  CHAIN_MS,
  HOLDS,
  RESPONSE_MS,
  clearLimits,
  continues,
  expectTimeouts,
  holdThenLeave,
  released,
  setLimits,
  settled,
  timeouts,
} from "./auto-continue";
import { journey, signIn, waitForAttribute } from "./browser";
import {
  endRun,
  endShownRun,
  instruct,
  memberWithName,
  runScripted,
  runStatus,
  ticketStates,
  showRun,
  startRun,
  ticketOf,
  waitFor,
  waitForReviews,
  waitIdle,
  waitTickets,
} from "./run";
import { pool } from "./stack";

// The slow reply streams for as long as this.
const SLOW_REPLY_MS = 30_000;

// The rack lists these runs, left to right.
async function assertOrder(page: Page, runs: string[]) {
  const tickets = await page.getByTestId("run-ticket").all();
  assert.deepEqual(
    await Promise.all(tickets.map((ticket) => ticket.getAttribute("data-run-id"))),
    runs,
  );
}

// The run id of the ticket that holds focus, or what else does.
const focusedRun = (page: Page) =>
  page.evaluate(
    () =>
      document.activeElement?.getAttribute("data-run-id") ??
      document.activeElement?.getAttribute("data-testid"),
  );

// Moves a run's end into the past. The next read of the open runs ends it, as it does when its time is up.
const timeOut = (runId: string) =>
  pool().query(`UPDATE ctf.games SET ends_at=now()-interval '1 minute' WHERE id=$1`, [runId]);

journey(
  "D8: a run that times out off screen keeps its ticket in place, and a start opens a ticket to its right",
  async ({ page }) => {
    await memberWithName(page, "d8");
    const pane = page.getByTestId("session-pane");
    const runs: string[] = [];
    try {
      runs.push(await startRun(page));
      await runScripted(pane, "list");
      runs.push(await startRun(page, "run"));
      await runScripted(pane, "list");
      const [first, second] = runs;
      await waitTickets(page, ["waiting", "waiting"]);

      // The first run's time runs out while the second is on screen.
      await timeOut(first);
      await waitTickets(page, ["timeup", "waiting"]);
      await assertOrder(page, [first, second]);
      assert.equal(
        await page.getByTestId("run-ticket-time").count(),
        1,
        "only the open run has a clock",
      );
      await waitForAttribute(page.getByTestId("run-new"), "data-state", "ready");

      // D11: a start adds a ticket on the right, and a switch, a status change and an end keep the order.
      runs.push(await startRun(page, "run"));
      const third = runs[2];
      await waitTickets(page, ["timeup", "waiting", "new"]);
      await assertOrder(page, runs);
      await showRun(page, first);
      await waitTickets(page, ["timeup", "waiting", "new"]);
      await assertOrder(page, runs);
      await showRun(page, third);
      await instruct(pane, `${KEYWORDS.slow} please`);
      await waitTickets(page, ["timeup", "waiting", "working"]);
      await assertOrder(page, runs);
      await waitTickets(page, ["timeup", "waiting", "waiting"], SLOW_REPLY_MS);
      await waitIdle(pane);
      await endShownRun(page);
      await waitTickets(page, ["timeup", "waiting", "ended"]);
      await assertOrder(page, runs);
      for (const run of runs) await waitForReviews(run);
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);

journey(
  "D9: × on an open ticket asks first, Cancel leaves the run active, and ending it leaves its ticket as ended",
  async ({ page }) => {
    await memberWithName(page, "d9");
    const pane = page.getByTestId("session-pane");
    const runs: string[] = [];
    try {
      runs.push(await startRun(page));
      await runScripted(pane, "list");
      runs.push(await startRun(page, "run"));
      const [first, second] = runs;
      await waitTickets(page, ["waiting", "new"]);

      // The × of a run that is not on screen ends that run, not the one on screen.
      await page.getByTestId("run-ticket-close").nth(0).click();
      await page.getByTestId("run-end-confirm").waitFor();
      // The dialog names the run it would end, which is not the one on screen.
      assert.ok(
        ((await page.getByTestId("run-end-title").textContent()) ?? "").includes(
          first.slice(0, 8).toUpperCase(),
        ),
      );
      await page.keyboard.press("Escape");
      await page.getByTestId("run-end-confirm").waitFor({ state: "detached" });
      assert.equal(await runStatus(first), "active");
      await waitTickets(page, ["waiting", "new"]);

      await page.getByTestId("run-ticket-close").nth(0).click();
      await page.getByTestId("run-end-confirm").click();
      await page.getByTestId("run-end-confirm").waitFor({ state: "detached" });
      await waitTickets(page, ["ended", "new"]);
      assert.equal(await runStatus(first), "ended");
      assert.equal(await runStatus(second), "active");
      await assertOrder(page, runs);
      await waitForAttribute(await ticketOf(page, second), "aria-current", "true");
      for (const run of runs) await waitForReviews(run);
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);

journey(
  "D10: × on an ended ticket removes it with no dialog and the others keep their order",
  async ({ page }) => {
    await memberWithName(page, "d10");
    const pane = page.getByTestId("session-pane");
    const runs: string[] = [];
    try {
      runs.push(await startRun(page));
      await runScripted(pane, "list");
      await endShownRun(page);
      runs.push(await startRun(page, "run"));
      await runScripted(pane, "list");
      runs.push(await startRun(page, "run"));
      await waitTickets(page, ["ended", "waiting", "new"]);

      await page.getByTestId("run-ticket-close").nth(0).click();
      await waitTickets(page, ["waiting", "new"]);
      assert.equal(await page.getByTestId("run-end-confirm").count(), 0, "no dialog");
      // Focus moves to the ticket that followed, so a keyboard player keeps their place.
      assert.equal(await focusedRun(page), runs[1], "focus moved to the next ticket");

      await assertOrder(page, runs.slice(1));
      assert.equal(await runStatus(runs[1]), "active");

      // With no ticket after it, focus goes to the start control.
      await endShownRun(page);
      await waitTickets(page, ["waiting", "ended"]);
      await page.getByTestId("run-ticket-close").nth(1).click();
      await waitTickets(page, ["waiting"]);
      assert.equal(await focusedRun(page), "run-new", "focus moved to the start control");
      for (const run of runs) await waitForReviews(run);
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);

journey(
  "D12: an ended ticket survives a reload, a closed one does not, and another account does not see them",
  async ({ page }) => {
    const email = await memberWithName(page, "d12");
    const pane = page.getByTestId("session-pane");
    const runs: string[] = [];
    try {
      runs.push(await startRun(page));
      await runScripted(pane, "list");
      await endShownRun(page);
      runs.push(await startRun(page, "run"));
      await waitTickets(page, ["ended", "new"]);

      await page.reload();
      await waitTickets(page, ["ended", "new"]);
      await assertOrder(page, runs);

      // Another account in the same browser has tickets of its own.
      await page.context().clearCookies();
      await memberWithName(page, "d12b");
      runs.push(await startRun(page));
      await waitTickets(page, ["new"]);
      await assertOrder(page, runs.slice(2));

      await page.context().clearCookies();
      await signIn(page, email, "/play");
      await page.getByTestId("run-ticket").first().waitFor();
      await waitTickets(page, ["ended", "new"]);
      await assertOrder(page, runs.slice(0, 2));

      // Closing the ended ticket takes it out of storage as well.
      await page.getByTestId("run-ticket-close").nth(0).click();
      await waitTickets(page, ["new"]);
      await page.reload();
      await waitTickets(page, ["new"]);
      await assertOrder(page, [runs[1]]);
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);

journey(
  "D13: a second browser lists every open run, and a chain watched by both never passes its limit, not even after a reload",
  async ({ page, fresh, expectServerFailure }) => {
    expectTimeouts(expectServerFailure, HOLDS);
    const email = await memberWithName(page, "d13");
    const runs: string[] = [];
    try {
      await setLimits(AUTO_LIMITS);
      const [first, second] = await holdThenLeave(page, runs);
      // The first browser's chain is running when the second one opens.
      const other = await fresh();
      await signIn(other, email, "/play");
      await other.getByTestId("run-ticket").first().waitFor();
      await assertOrder(other, [first, second]);
      // The second browser shows the run whose chain runs in the first.
      await showRun(other, first);

      await waitFor(
        "the chain to reach its limit",
        async () => (await timeouts(first)).length === HOLDS,
        CHAIN_MS,
      );
      await released(first);
      await sleep(RESPONSE_MS);
      assert.equal(
        (await continues(first)).length,
        AUTO_TURNS,
        "continues with two pages watching",
      );

      // With the other run ended, a reload opens run A itself. Its chain is spent, so none starts.
      await other.getByTestId("run-ticket-close").nth(1).click();
      await other.getByTestId("run-end-confirm").click();
      await waitTickets(other, ["waiting", "ended"]);
      await other.reload();
      await other.getByTestId("session-pane").waitFor();
      await waitTickets(other, ["waiting", "ended"]);
      await waitForAttribute(await ticketOf(other, first), "aria-current", "true");
      await sleep(RESPONSE_MS);
      assert.equal((await continues(first)).length, AUTO_TURNS, "a reload started a chain");
    } finally {
      await settled(runs);
      await clearLimits(AUTO_LIMITS);
      for (const run of runs) await endRun(run);
    }
  },
);

journey("D14: two tabs of one account keep one list of tickets", async ({ page }) => {
  await memberWithName(page, "d14");
  const pane = page.getByTestId("session-pane");
  const runs: string[] = [];
  try {
    runs.push(await startRun(page));
    await runScripted(pane, "list");
    await endShownRun(page);
    runs.push(await startRun(page, "run"));
    await waitTickets(page, ["ended", "new"]);

    const tab = await page.context().newPage();
    await tab.goto("/play");
    await waitTickets(tab, ["ended", "new"]);
    // Closing the ended ticket in one tab takes it out of the other, with no reload.
    await page.getByTestId("run-ticket-close").nth(0).click();
    await waitTickets(page, ["new"]);
    await waitTickets(tab, ["new"]);
    // And a run started in the first tab, then ended there, shows as ended in the second.
    await endShownRun(page);
    await waitTickets(page, ["ended"]);
    await waitTickets(tab, ["ended"]);
    for (const run of runs) await waitForReviews(run);
  } finally {
    for (const run of runs) await endRun(run);
  }
});

journey(
  "D15: when the open runs cannot be read, no ticket is marked ended for want of an answer",
  async ({ page, expectFailure }) => {
    expectFailure(500, "/api/games");
    await memberWithName(page, "d15");
    const pane = page.getByTestId("session-pane");
    const runs: string[] = [];
    try {
      runs.push(await startRun(page));
      await runScripted(pane, "list");
      await endShownRun(page);
      runs.push(await startRun(page, "run"));
      await waitTickets(page, ["ended", "new"]);

      await page.route(
        (url) => url.pathname === "/api/games",
        (route) =>
          route.request().method() === "GET"
            ? route.fulfill({ status: 500, json: { error: "unavailable" } })
            : route.continue(),
      );
      await page.goto(`/runs/${runs[1]}`);
      await page.getByTestId("run-status").waitFor();
      await page.waitForTimeout(1000);
      assert.deepEqual(
        await ticketStates(page),
        [],
        "tickets read as ended with no read to say so",
      );
      for (const run of runs) await waitForReviews(run);
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);

journey(
  "D7: at 375 px three runs fit side by side, each with its number, time and budget",
  async ({ page }) => {
    // The narrowest iPhones in use, such as the SE and the mini.
    await page.setViewportSize({ width: 375, height: 667 });
    await memberWithName(page, "d7");
    const pane = page.getByTestId("session-pane");
    const runs: string[] = [];
    try {
      for (const from of ["play", "run", "run"] as const) {
        runs.push(await startRun(page, from));
        if (from !== "run" || runs.length < 3) await runScripted(pane, "list");
      }
      await waitTickets(page, ["waiting", "waiting", "new"]);

      const row = page.getByTestId("run-rack-row");
      const sizes = await row.evaluate((element) => ({
        scroll: element.scrollWidth,
        client: element.clientWidth,
      }));
      assert.ok(sizes.scroll <= sizes.client, `the rack scrolls: ${JSON.stringify(sizes)}`);
      const frame = await row.boundingBox();
      assert.ok(frame);
      for (const [index, run] of runs.entries()) {
        const ticket = await ticketOf(page, run);
        const box = await ticket.boundingBox();
        assert.ok(box && box.x >= frame.x - 1 && box.x + box.width <= frame.x + frame.width + 1);
        assert.equal(await ticket.getByTestId("run-ticket-number").textContent(), `${index + 1}`);
        for (const figure of [
          ticket.getByTestId("run-ticket-time"),
          ticket.getByTestId("run-ticket-budget"),
        ]) {
          const inner = await figure.boundingBox();
          assert.ok(
            inner && inner.x + inner.width <= box.x + box.width,
            `a figure of run ${index + 1} is cut off`,
          );
        }
      }

      const time = await page.getByTestId("run-time-left").boundingBox();
      assert.ok(time);
      const apart = (box: { x: number; y: number; width: number; height: number } | null) =>
        !!box &&
        (time.x + time.width <= box.x ||
          box.x + box.width <= time.x ||
          time.y + time.height <= box.y ||
          box.y + box.height <= time.y);
      assert.ok(apart(await page.getByTestId("report-open").boundingBox()), "time overlaps Report");
      for (const [button, name] of [
        [await page.getByTestId("run-files-button").boundingBox(), "Files"],
        [await page.getByTestId("run-details").boundingBox(), "Details"],
      ] as const) {
        assert.ok(apart(button), `time overlaps ${name}`);
        // The run bar's buttons stay on the screen, with a few pixels to spare.
        assert.ok(
          button && button.x >= 0 && button.x + button.width <= 375 - 4,
          `${name} is cut off`,
        );
      }
      for (const run of runs) await waitForReviews(run);
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);
