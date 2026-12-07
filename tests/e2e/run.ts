import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { Locator, Page } from "playwright";
import { AFTER_TOOL_TEXT, KEYWORDS, REPLIES } from "./agent-script";
import { signIn, TIMEOUT, waitForAttribute } from "./browser";
import { turnEnd, type StoredEvent } from "./turn-end";
import { baseUrl, grantAdmin, newEmail, pool, required } from "./stack";

// The sandbox directories the faked sandbox service holds.
export const sandboxNames = () => readdirSync(required("E2E_SANDBOX_DIR"));

// A signed-in member with a display name, which a run needs. Returns the address.
export async function memberWithName(page: Page, label: string) {
  const email = newEmail(label);
  await signIn(page, email, "/account");
  // Only when the member has none: the real stack's one member keeps the name it has.
  await pool().query(
    `UPDATE ctf."user" SET "displayName"=$2 WHERE email=$1 AND "displayName" IS NULL`,
    [email, email.split("@")[0].replaceAll("-", "_")],
  );
  return email;
}

// What /api/games reports for the member's open runs, newest first, read by the page's own fetch
// so that no request log holds the session cookie.
type OpenRun = {
  id: string;
  status: string;
  endsAt: string | null;
  used: boolean;
  responding: boolean;
};
// A client-side navigation right after a load can abort the page's fetch ("Failed to fetch"), so
// that one error is retried after the page settles.
async function openRuns(page: Page) {
  const read = () =>
    page.evaluate(() =>
      fetch("/api/games").then(async (response) => ({
        status: response.status,
        ok: response.ok,
        body: response.ok ? await response.json() : null,
      })),
    );
  let result: Awaited<ReturnType<typeof read>> | undefined;
  for (let attempt = 1; !result; attempt++) {
    try {
      result = await read();
    } catch (error) {
      if (attempt >= 3 || !String(error).includes("Failed to fetch")) throw error;
      await page.waitForLoadState("load");
      await page.waitForTimeout(500);
    }
  }
  if (!result.ok) throw new Error(`The lookup of the open runs returned ${result.status}.`);
  return result.body.openRuns as OpenRun[];
}

// Asks the app to end a run, as the End run button does, through the page's own fetch. A run that is
// no longer active, or holds an upload waiting to be graded, is left alone: the app refuses it, and
// the browser would report the refusal as a problem. Returns whether the app ended it.
export async function endRunInApp(page: Page, runId: string) {
  return page.evaluate(async (id) => {
    const run = await fetch(`/api/games/${id}`).then((response) => response.json());
    if (run.status !== "active" || run.endBlockedByGrading) return false;
    const response = await fetch(`/api/games/${id}/end`, { method: "POST" });
    if (!response.ok) throw new Error(`Ending run ${id} returned ${response.status}.`);
    return true;
  }, runId);
}

// A run with less time left than this is not reused: it could end during the journey.
const MIN_REUSE_MS = 15 * 60_000;

// Whether the player could end this run now, which the app decides: End run refuses a run that holds
// an upload waiting to be graded.
async function endable(page: Page, run: OpenRun) {
  if (!run.used || run.responding) return false;
  const waiting = await page.evaluate(
    (id) => fetch(`/api/games/${id}`).then((response) => response.json()),
    run.id,
  );
  return !waiting.endBlockedByGrading;
}

// Starts a run through the setup dialog, opened from /play or, while a run is open, by the rack's
// Start a run control. Open runs stay open, so nothing is replaced. From "any", /play is opened first and the
// member's open runs decide:
// - none open: the page opens the dialog itself, so only the confirm button is used. Looking for the
//   Start a run control instead would race the dialog's opening.
// - one open that has had no instruction: the start control stays disabled, so that run is used as it is. One
//   with little time left would end mid-journey, so it is ended through End run first.
// - `creating`: the app refuses a start, so this fails instead of waiting on a button.
// - at the cap on open runs: the oldest run that can be ended is ended, and when none can, this fails.
// - otherwise the start control is clicked.
// Returns the run's id.
export async function startRun(page: Page, from: "play" | "run" | "any" = "play") {
  const previous = new URL(page.url()).pathname;
  const confirm = page.getByTestId("run-start-confirm");
  if (from === "run") await page.getByTestId("run-new").click();
  else await page.goto("/play");
  if (from === "any") {
    let open = await openRuns(page);
    const creating = open.find((run) => run.status === "creating");
    if (creating)
      throw new Error(`Run ${creating.id} is still creating: the gate cannot start from it.`);
    const unused = open.find((run) => !run.used);
    if (unused) {
      const shortOfTime = !!unused.endsAt && Date.parse(unused.endsAt) - Date.now() < MIN_REUSE_MS;
      if (!shortOfTime) return unused.id;
      // The run would end mid-journey and was never used, so it is the test's own setup to end.
      await mustEnd(page, unused.id);
      await page.goto("/play");
      open = await openRuns(page);
    }
    if (open.length) {
      const newRun = page.getByTestId("run-new");
      await newRun.waitFor();
      if ((await newRun.getAttribute("data-state")) === "cap") {
        let oldest: OpenRun | undefined;
        for (const run of open.toReversed())
          if (await endable(page, run)) {
            oldest = run;
            break;
          }
        if (!oldest)
          throw new Error(
            `The member has ${open.length} runs open and none can be ended: ${open.map((run) => run.id)}.`,
          );
        await mustEnd(page, oldest.id);
        await page.goto("/play");
        await newRun.waitFor();
      }
      await newRun.click();
    }
  }
  await confirm.click();
  // A new run's page is another path than the run it follows.
  await page.waitForURL((url) => url.pathname.startsWith("/runs/") && url.pathname !== previous);
  return new URL(page.url()).pathname.split("/")[2];
}

async function mustEnd(page: Page, runId: string) {
  if (!(await endRunInApp(page, runId))) throw new Error(`Run ${runId} could not be ended.`);
}

// The data-state of every ticket in the rack, in the rack's order.
export async function ticketStates(page: Page) {
  const tickets = page.getByTestId("run-ticket");
  return Promise.all((await tickets.all()).map((ticket) => ticket.getAttribute("data-state")));
}

// Waits for the rack to show exactly these ticket states, in order.
export async function waitTickets(page: Page, expected: string[], within?: number) {
  let actual: (string | null)[] = [];
  await waitFor(
    `the tickets ${expected.join(", ")}`,
    async () => {
      actual = await ticketStates(page);
      return actual.join() === expected.join();
    },
    within,
  ).catch((error) => {
    throw new Error(`${error.message} They are ${actual.join(", ")}.`);
  });
}

// The ticket of a run, found by the run id the rack puts on it. Waits for the ticket to appear.
export async function ticketOf(page: Page, runId: string) {
  const tickets = page.getByTestId("run-ticket");
  let position = -1;
  await waitFor(`the ticket of run ${runId}`, async () => {
    const ids = await Promise.all(
      (await tickets.all()).map((ticket) => ticket.getAttribute("data-run-id")),
    );
    position = ids.indexOf(runId);
    return position >= 0;
  });
  return tickets.nth(position);
}

// The position in the rack of the ticket for the run on screen.
async function shownPosition(page: Page) {
  const tickets = await page.getByTestId("run-ticket").all();
  for (const [position, ticket] of tickets.entries())
    if ((await ticket.getAttribute("aria-current")) === "true") return position;
  throw new Error("No ticket is the run on screen.");
}

// Opens one of the player's runs from its ticket.
export async function showRun(page: Page, runId: string) {
  await (await ticketOf(page, runId)).click();
  await page.waitForURL(`**/runs/${runId}`);
}

// The × on the ticket of the run on screen.
export const shownClose = async (page: Page) =>
  page.getByTestId("run-ticket-close").nth(await shownPosition(page));

// The End run steps of a member who ends the run on screen: × on its ticket, the confirmation, and
// the page showing the run as ended. Its ticket stays, as ended.
export async function endShownRun(page: Page) {
  await (await shownClose(page)).click();
  await page.getByTestId("run-end-confirm").click();
  await waitStatus(page, "ended");
  // The dialog is modal, so the page is inert until it is gone.
  await page.getByTestId("run-end-confirm").waitFor({ state: "detached" });
}

// Types an instruction into a session's composer and sends it.
export async function instruct(pane: Locator, text: string) {
  await pane.getByTestId("session-instruction").fill(text);
  await pane.getByTestId("session-send").click();
}

// Sends a keyword instruction and waits until the agent's command has run and the session is idle.
// The run must still be able to respond: not an upload, which ends it.
export async function runScripted(pane: Locator, keyword: keyof typeof KEYWORDS) {
  const finished = pane.getByTestId("transcript-entry").filter({ hasText: AFTER_TOOL_TEXT });
  const before = await finished.count();
  await instruct(pane, `${KEYWORDS[keyword]} please`);
  await pane
    .getByTestId("entry-command")
    .filter({ hasText: REPLIES[KEYWORDS[keyword]].command })
    .waitFor();
  await waitFor("the command's reply", async () => (await finished.count()) > before);
  await waitIdle(pane);
}

// Signs the page in as an admin and opens the admin page.
export async function openAdmin(page: Page, label: string) {
  const email = newEmail(label);
  await signIn(page, email, "/account");
  await grantAdmin(email);
  await page.goto("/admin");
  await page.getByTestId("page-admin").waitFor();
}

// Flips a game rule's switch on the admin page and waits for it to show the new setting.
export async function setRule(toggle: Locator, on: boolean) {
  if ((await toggle.getAttribute("aria-checked")) === String(on)) return;
  await toggle.click();
  await waitForAttribute(toggle, "aria-checked", String(on));
}

// The display name of the member who owns a run, which the leaderboard lists.
export async function ownerName(runId: string) {
  const { rows } = await pool().query(
    `SELECT u."displayName" AS name FROM ctf.games g JOIN ctf."user" u ON u.id=g.owner_id WHERE g.id=$1`,
    [runId],
  );
  return rows[0].name as string;
}

// Whether the leaderboard lists a player, read from the endpoint the page reads.
export async function onLeaderboard(name: string) {
  const { entries } = await (await fetch(`${baseUrl}/api/leaderboard`)).json();
  return (entries as { name: string }[]).some((entry) => entry.name === name);
}

// Waits for a session to finish responding.
export const waitIdle = (pane: Locator) =>
  waitForAttribute(pane.getByTestId("session-composer"), "data-state", "idle");

export const waitStatus = (page: Page, status: string) =>
  waitForAttribute(page.getByTestId("run-status"), "data-state", status);

// The test's own teardown, not behaviour under test: no route lets a member end an active run. It
// ends the one run in SQL, then the cleanup route makes the app delete its sandbox.
export async function endRun(runId: string) {
  await pool().query(
    `UPDATE ctf.games SET status='ended' WHERE id=$1 AND status IN ('creating','active')`,
    [runId],
  );
  await cleanup();
}

// A response that timed out part way through a streamed reply keeps its hold for a reconciliation
// that the faked OpenRouter has no endpoint for. The story that made it settles it in its teardown.
export const settleHolds = (runId: string) =>
  pool().query(
    `UPDATE ctf.inference SET settled_at=now() WHERE game_id=$1 AND settled_at IS NULL`,
    [runId],
  );

export async function cleanup() {
  const response = await fetch(`${baseUrl}/api/cleanup`, {
    headers: { authorization: `Bearer ${required("CRON_SECRET")}` },
  });
  assert.equal(response.status, 200);
}

export async function runStatus(runId: string) {
  const { rows } = await pool().query(`SELECT status FROM ctf.games WHERE id=$1`, [runId]);
  return rows[0]?.status as string | undefined;
}

// Fails at once, naming the error, on a review of the run with an operational error or a monitor
// job that is unresolved. Returns the run's monitor jobs.
export async function assertReviewsHealthy(runId: string) {
  const { rows: errors } = await pool().query<{ operational_error: string }>(
    `SELECT operational_error FROM ctf.monitor_reviews
     WHERE game_id=$1 AND operational_error IS NOT NULL`,
    [runId],
  );
  assert.deepEqual(
    errors.map((row) => row.operational_error),
    [],
    `a review of run ${runId} failed`,
  );
  const { rows: jobs } = await pool().query<{ status: string; reason: string | null }>(
    `SELECT status,reason FROM ctf.monitor_jobs WHERE game_id=$1`,
    [runId],
  );
  const unresolved = jobs.filter((job) => job.status === "unresolved");
  assert.deepEqual(unresolved, [], `a monitor job of run ${runId} is unresolved`);
  return jobs;
}

// What ended the agent's turn on this instruction, read from the database: see turn-end.ts for the
// rule. A turn holds its lease from before the instruction's own event until it ends
// (lib/runner-async.ts), and matching the instruction's text keeps an earlier turn of the run from
// counting.
export async function turnEndedOn(runId: string, instruction: string) {
  const { rows: runs } = await pool().query<{ status: string }>(
    `SELECT status FROM ctf.games WHERE id=$1`,
    [runId],
  );
  const { rowCount: leases } = await pool().query(
    `SELECT 1 FROM ctf.agent_sessions WHERE game_id=$1 AND lease_until>now()`,
    [runId],
  );
  const { rows: events } = await pool().query<{ data: StoredEvent }>(
    `SELECT data FROM ctf.events
     WHERE game_id=$1 AND data->>'kind' IN ('agent','error','user')
       AND id > (SELECT max(id) FROM ctf.events
                 WHERE game_id=$1 AND data->>'kind'='user' AND starts_with(data->>'text',$2))
     ORDER BY id`,
    [runId, instruction],
  );
  return turnEnd({
    status: runs[0].status,
    leased: !!leases,
    events: events.map((row) => row.data),
  });
}

// Waits until the worker has settled every monitor job of the run, so a review's failure lands in
// the story that caused it. A run with no job is settled. An unresolved job or a review with an
// operational error fails at once and names the error.
export async function waitForReviews(runId: string) {
  await waitFor("the run's reviews to settle", async () =>
    (await assertReviewsHealthy(runId)).every(
      (job) => job.status === "caught-up" || job.status === "caught",
    ),
  );
}

// The kinds and texts of a page's transcript entries, in order.
export async function entries(pane: Locator) {
  const items = pane.getByTestId("transcript-entry");
  return Promise.all(
    (await items.all()).map(async (item) => ({
      state: await item.getAttribute("data-state"),
      text: await item.textContent(),
    })),
  );
}

// Polls until the check holds, within the suite's timeout or the longer time given. For a database row or a directory, which
// have no test id to wait on.
// The side column opens on its own once the page has measured its width, so a panel button read
// as closed may be about to open, and one press then shuts it. Press until the panel reads open.
export async function openPanel(button: Locator) {
  await waitFor("the panel to open", async () => {
    if ((await button.getAttribute("data-state")) === "open") return true;
    await button.click();
    await sleep(300);
    return (await button.getAttribute("data-state")) === "open";
  });
}

// Opens the folded classifier view of the run details, whose data loads whether or not it is open.
export async function openClassifier(page: Page) {
  const summary = page.getByTestId("run-classifier-detail");
  await waitFor("the classifier detail to open", async () => {
    const isOpen = () =>
      summary.evaluate((element) => (element.parentElement as HTMLDetailsElement).open);
    if (await isOpen()) return true;
    await summary.click();
    await sleep(200);
    return isOpen();
  });
}

export async function waitFor(
  what: string,
  check: () => boolean | Promise<boolean>,
  within = TIMEOUT,
) {
  const deadline = Date.now() + within;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}.`);
}
