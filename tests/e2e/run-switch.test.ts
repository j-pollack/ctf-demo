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
// Generous for a loaded CI machine, and well under the held request.
const PENDING_WITHIN_MS = 300;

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

// The run is on screen: its ticket is current, and two frames have passed for the effects after it.
async function shown(page: Page, runId: string) {
  await waitForAttribute(await ticketOf(page, runId), "aria-current", "true");
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}

// Waits until the transcript is where it should be. A restore that never happens times out.
async function scrolledTo(page: Page, within: (position: { top: number; max: number }) => boolean) {
  let last = { top: -1, max: -1 };
  await waitFor("the transcript to be where the reader left it", async () => {
    last = await scrollOf(page);
    return within(last);
  }).catch((error) => {
    throw new Error(`${error.message} It is at ${JSON.stringify(last)}.`);
  });
  return last;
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
      // A wheel toward the start is the reader leaving the end; the position alone is not.
      const before = await transcript(page).evaluate((element) => {
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
        element.scrollTop = 150;
        return { top: element.scrollTop, max: element.scrollHeight - element.clientHeight };
      });
      assert.ok(before.max > 400, `the transcript does not scroll: ${JSON.stringify(before)}`);
      assert.ok(before.top < before.max - 100, "the reader is still at the end");
      // Let the reader's position register before leaving.
      await sleep(300);

      await showRun(page, b);
      await shown(page, b);
      await showRun(page, a);
      await shown(page, a);
      await scrolledTo(page, (back) => Math.abs(back.top - before.top) <= 4);

      // The second run was at its end when it was left, and is at its end again.
      await showRun(page, b);
      await shown(page, b);
      await scrolledTo(page, (end) => end.max - end.top <= 4);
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
    await shown(page, b);
    assert.deepEqual(await seen(page), [], "the inspector opened on the next run");
    await waitForAttribute(details, "aria-expanded", "false");
    for (const run of runs) await waitForReviews(run);
  } finally {
    for (const run of runs) await endRun(run);
  }
});

journey(
  "W2b: a reader keeps their place while the run they left goes on streaming",
  async ({ page }) => {
    await memberWithName(page, "w2b");
    const runs: string[] = [];
    try {
      runs.push(await startRun(page));
      await fill(page);
      runs.push(await startRun(page, "run"));
      await fill(page);
      const [a, b] = runs;
      await showRun(page, a);
      await shown(page, a);
      // The response streams for about 15 seconds. The reader scrolls up from it and leaves.
      await instruct(page.getByTestId("session-pane"), `${KEYWORDS.slow} please`);
      await waitFor(
        "the response to start",
        async () => (await page.getByTestId("transcript-live").count()) > 0,
      );
      const before = await transcript(page).evaluate((element) => {
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
        element.scrollTop = 150;
        return element.scrollTop;
      });
      await sleep(300);

      await showRun(page, b);
      await shown(page, b);
      await sleep(2000);
      await showRun(page, a);
      await shown(page, a);
      await scrolledTo(page, (back) => Math.abs(back.top - before) <= 4);
      // Output keeps arriving and does not pull the reader to the end.
      await sleep(1500);
      const later = await scrollOf(page);
      assert.ok(Math.abs(later.top - before) <= 4, `moved to ${later.top} from ${before}`);
      await waitFor(
        "the response to end",
        async () =>
          (await page.getByTestId("session-composer").getAttribute("data-state")) === "idle",
        30_000,
      );
      for (const run of runs) await waitForReviews(run);
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);

// Holds the read of one run, so a switch to it answers late.
const delayRead = (page: Page, runId: string, ms: number) =>
  page.route(
    (url) => url.pathname === `/api/games/${runId}` && !url.search,
    async (route) => {
      await sleep(ms);
      await route.continue();
    },
  );
const pendingTickets = (page: Page) =>
  page
    .getByTestId("run-ticket")
    .evaluateAll((tickets) =>
      tickets
        .filter((ticket) => ticket.getAttribute("data-pending") === "true")
        .map((ticket) => ticket.getAttribute("data-run-id")),
    );
const currentPath = (page: Page) => new URL(page.url()).pathname;

journey(
  "W5: the last click wins, and a click on the run on screen cancels a pending switch",
  async ({ page }) => {
    await memberWithName(page, "w5s");
    const runs: string[] = [];
    try {
      const pane = page.getByTestId("session-pane");
      for (const from of ["play", "run", "run"] as const) {
        runs.push(await startRun(page, from));
        await runScripted(pane, "list");
      }
      const [a, b, c] = runs;
      await showRun(page, a);
      await shown(page, a);

      // B is clicked first but its read answers last.
      await delayRead(page, b, 1500);
      await (await ticketOf(page, b)).click();
      await (await ticketOf(page, c)).click();
      await shown(page, c);
      await sleep(2000);
      assert.equal(currentPath(page), `/runs/${c}`, "the page ended on the earlier click");
      assert.deepEqual(await pendingTickets(page), [], "a ticket is still pending");
      await waitForAttribute(await ticketOf(page, c), "aria-current", "true");

      // A click on the run on screen takes back the switch that is still waiting.
      await delayRead(page, a, 1500);
      await (await ticketOf(page, a)).click();
      await (await ticketOf(page, c)).click();
      await sleep(2000);
      assert.equal(currentPath(page), `/runs/${c}`, "the cancelled switch still opened");
      assert.deepEqual(await pendingTickets(page), [], "a ticket is still pending");

      // B commits while C's read is still on its way: C keeps its pending look until it arrives.
      await showRun(page, a);
      await shown(page, a);
      await page.route(
        (url) => url.pathname === `/runs/${b}` && url.searchParams.has("_rsc"),
        async (route) => {
          await sleep(500);
          await route.continue();
        },
      );
      await delayRead(page, c, 1800);
      const read = page.waitForResponse(
        (response) => new URL(response.url()).pathname === `/api/games/${b}`,
      );
      await (await ticketOf(page, b)).click();
      // B's read is in, so B's switch is under way when C is clicked.
      await read;
      await sleep(50);
      await (await ticketOf(page, c)).click();
      await waitFor("B to commit", async () => currentPath(page) === `/runs/${b}`);
      assert.deepEqual(await pendingTickets(page), [c], "B's commit ended C's pending look");
      await shown(page, c);
      assert.deepEqual(await pendingTickets(page), []);
      for (const run of runs) await waitForReviews(run);
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);
