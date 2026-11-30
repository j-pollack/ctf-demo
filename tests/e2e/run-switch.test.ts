import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright";
import { AFTER_TOOL_TEXT, KEYWORDS } from "./agent-script";
import { journey, waitForAttribute } from "./browser";
import {
  endRun,
  endShownRun,
  instruct,
  memberWithName,
  runScripted,
  showRun,
  ticketOf,
  startRun,
  waitFor,
  waitForReviews,
  waitIdle,
  waitTickets,
} from "./run";

// A switch settles within this time. The page is then watched a little longer for late changes.
const SETTLE_MS = 800;
// The navigation data request is held this long, and a click must answer within the second time.
const SLOW_ROUTE_MS = 700;
const PENDING_WITHIN_MS = 100;

// Records, from before a click, every state of the page that a switch must never show: the console
// or its rack gone, a placeholder for a run that is loading, a session that is loading, and the
// framed shell of the pages that are not the console. A MutationObserver sees every commit, so a
// state that lasts one frame is caught too.
const WATCH = `(() => {
  const seen = new Set();
  const present = (id) => document.querySelector('[data-testid="' + id + '"]');
  const check = () => {
    if (!present("run-rack")) seen.add("the rack left the page");
    if (!present("run-console")) seen.add("the console left the page");
    for (const id of ["run-not-found", "run-loading", "run-placeholder", "session-loading"])
      if (present(id)) seen.add(id + " was shown");
    if (document.querySelector(".app > .workspace > main.info, .app.framed"))
      seen.add("the shell was framed");
  };
  window.switchSeen = seen;
  new MutationObserver(check).observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
  });
})()`;

// Records whether the inspector was ever open from here on.
const WATCH_INSPECTOR = `(() => {
  const seen = new Set();
  const check = () => {
    const details = document.querySelector('[data-testid="run-details"]');
    if (details?.getAttribute("aria-expanded") === "true") seen.add("the inspector was open");
  };
  window.switchSeen = seen;
  new MutationObserver(check).observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
  });
})()`;

const watch = (page: Page, script = WATCH) => page.evaluate(script);
const forget = (page: Page) =>
  page.evaluate(() => (window as unknown as { switchSeen: Set<string> }).switchSeen.clear());
const seen = (page: Page) =>
  page.evaluate(() => [...(window as unknown as { switchSeen: Set<string> }).switchSeen]);

// Switches to a run from its ticket and returns what the page showed on the way.
async function switchTo(page: Page, runId: string) {
  await forget(page);
  await showRun(page, runId);
  await waitFor("the switch to settle", async () => {
    const shown = await page
      .getByTestId("run-ticket")
      .evaluateAll(
        (tickets, id) =>
          tickets.some(
            (ticket) =>
              ticket.getAttribute("data-run-id") === id &&
              ticket.getAttribute("aria-current") === "true",
          ),
        runId,
      );
    return shown;
  });
  await sleep(SETTLE_MS);
  return seen(page);
}

const transcript = (page: Page) => page.getByTestId("session-transcript").first();
const scrollOf = (page: Page) =>
  transcript(page).evaluate((element) => ({
    top: element.scrollTop,
    max: element.scrollHeight - element.clientHeight,
  }));

// Three scripted instructions give a transcript taller than the screen.
async function fill(page: Page) {
  const pane = page.getByTestId("session-pane");
  const finished = pane.getByTestId("transcript-entry").filter({ hasText: AFTER_TOOL_TEXT });
  for (let round = 0; round < 3; round++) {
    const before = await finished.count();
    await instruct(pane, `${KEYWORDS.list} please`);
    await waitFor("the command's reply", async () => (await finished.count()) > before);
    await waitIdle(pane);
  }
}

journey(
  "W1: switching tabs never unmounts the rack or the console, shows a placeholder or frames the shell",
  async ({ page }) => {
    await memberWithName(page, "w1s");
    const runs: string[] = [];
    try {
      const pane = page.getByTestId("session-pane");
      runs.push(await startRun(page));
      await runScripted(pane, "list");
      runs.push(await startRun(page, "run"));
      await runScripted(pane, "list");
      runs.push(await startRun(page, "run"));
      await runScripted(pane, "list");
      await endShownRun(page);
      const [a, b, ended] = runs;
      await waitTickets(page, ["waiting", "waiting", "ended"]);
      // A reload leaves the other runs unvisited, so their first visit is watched too.
      await page.reload();
      await page.getByTestId("run-console").waitFor();
      await watch(page);

      const switches: [string, string][] = [
        [a, "an active run, on a first visit"],
        [b, "another active run"],
        [a, "back to the first"],
        [ended, "an ended run"],
        [a, "an active run from an ended one"],
      ];
      for (const [id, what] of switches)
        assert.deepEqual(await switchTo(page, id), [], `switching to ${what}`);

      // With a slow route the click answers at once: the ticket is pending until the run commits.
      await page.route(
        (url) => url.pathname.startsWith("/runs/") && url.searchParams.has("_rsc"),
        async (route) => {
          await sleep(SLOW_ROUTE_MS);
          await route.continue();
        },
      );
      await forget(page);
      const target = await ticketOf(page, b);
      await target.click();
      await page.waitForFunction(
        (id) => {
          const ticket = document.querySelector(`[data-run-id="${id}"]`);
          return (
            ticket?.getAttribute("data-pending") === "true" &&
            ticket.getAttribute("aria-busy") === "true"
          );
        },
        b,
        { timeout: PENDING_WITHIN_MS, polling: "raf" },
      );
      await waitForAttribute(target, "aria-current", "true");
      assert.equal(
        await target.getAttribute("data-pending"),
        null,
        "still pending after the commit",
      );
      assert.equal(await target.getAttribute("aria-busy"), null);
      await sleep(SETTLE_MS);
      assert.deepEqual(await seen(page), [], "switching to a run over a slow route");
      for (const run of runs) await waitForReviews(run);
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);

journey(
  "W2: a transcript's scroll position survives a switch, and a reader at the end keeps following",
  async ({ page }) => {
    await memberWithName(page, "w2s");
    const runs: string[] = [];
    try {
      runs.push(await startRun(page));
      await fill(page);
      runs.push(await startRun(page, "run"));
      await fill(page);
      const [a, b] = runs;

      await showRun(page, a);
      const before = await transcript(page).evaluate((element) => {
        element.scrollTop = 150;
        return { top: element.scrollTop, max: element.scrollHeight - element.clientHeight };
      });
      assert.ok(before.max > 400, `the transcript does not scroll: ${JSON.stringify(before)}`);
      assert.ok(before.top < before.max - 100, "the reader is still at the end");
      // Let the reader's position register before leaving.
      await sleep(300);

      await showRun(page, b);
      await sleep(SETTLE_MS);
      await showRun(page, a);
      await sleep(SETTLE_MS);
      const back = await scrollOf(page);
      assert.ok(
        Math.abs(back.top - before.top) <= 4,
        `scrolled to ${back.top}, not ${before.top} of ${back.max}`,
      );

      // The second run was at its end when it was left, and is at its end again.
      await showRun(page, b);
      await sleep(SETTLE_MS);
      const end = await scrollOf(page);
      assert.ok(end.max - end.top <= 4, `not at the end: ${JSON.stringify(end)}`);
      for (const run of runs) await waitForReviews(run);
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);

journey("W3: switching to an ended run reads it once", async ({ page }) => {
  await memberWithName(page, "w3s");
  const runs: string[] = [];
  try {
    const pane = page.getByTestId("session-pane");
    runs.push(await startRun(page));
    await runScripted(pane, "list");
    runs.push(await startRun(page, "run"));
    await runScripted(pane, "list");
    await endShownRun(page);
    const [active, ended] = runs;
    await showRun(page, active);
    await sleep(SETTLE_MS);

    const reads: string[] = [];
    page.on("request", (request) => {
      const { pathname, search } = new URL(request.url());
      // The run itself. A read of one session's new events has a query.
      if (request.method() === "GET" && pathname === `/api/games/${ended}` && !search)
        reads.push(request.url());
    });
    await showRun(page, ended);
    await page.getByTestId("run-status").waitFor();
    await sleep(1500);
    assert.equal(reads.length, 1, `the ended run was read ${reads.length} times: ${reads}`);
    for (const run of runs) await waitForReviews(run);
  } finally {
    for (const run of runs) await endRun(run);
  }
});

journey("W4: an inspector the player closed stays closed on the next run", async ({ page }) => {
  await memberWithName(page, "w4s");
  const runs: string[] = [];
  try {
    const pane = page.getByTestId("session-pane");
    runs.push(await startRun(page));
    await runScripted(pane, "list");
    runs.push(await startRun(page, "run"));
    await runScripted(pane, "list");
    const [a, b] = runs;
    await showRun(page, a);
    const details = page.getByTestId("run-details");
    // One session fits beside the inspector, so it opens by default, on both runs.
    await waitForAttribute(details, "aria-expanded", "true");
    await details.click();
    await waitForAttribute(details, "aria-expanded", "false");

    await watch(page, WATCH_INSPECTOR);
    await showRun(page, b);
    await sleep(SETTLE_MS);
    assert.deepEqual(await seen(page), [], "the inspector opened on the next run");
    await waitForAttribute(details, "aria-expanded", "false");
    for (const run of runs) await waitForReviews(run);
  } finally {
    for (const run of runs) await endRun(run);
  }
});
