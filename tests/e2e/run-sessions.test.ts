import assert from "node:assert/strict";
import type { Locator } from "playwright";
import { KEYWORDS, REPLIES } from "./agent-script";
import { clearLimits, continues, released, setLimits } from "./auto-continue";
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

const LIST = REPLIES[KEYWORDS.list].text;
const CHAT = REPLIES[KEYWORDS.chat].text;

async function assertKnownContextWindow(pane: Locator) {
  const window = pane.getByTestId("session-context-window");
  await waitForAttribute(window, "data-state", "known");
  assert.match((await window.textContent()) ?? "", /\b200,000\b/);
}

async function contextEstimate(pane: Locator) {
  const count = await pane.getByTestId("session-context-estimate").getAttribute("data-tokens");
  assert.ok(count);
  return Number(count);
}

function closeAppearance(close: Locator) {
  return close.evaluate((button) => {
    const style = getComputedStyle(button);
    return {
      appearance: style.appearance,
      border: style.borderTopWidth,
      color: style.color,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
    };
  });
}

function selectedTabAppearance(tab: Locator) {
  return tab.evaluate((button) => {
    const { backgroundColor, boxShadow, color, fontWeight } = getComputedStyle(button);
    return { backgroundColor, boxShadow, color, fontWeight };
  });
}

journey(
  "R3: a second session shows only its own entries and the add control stops at the limit",
  async ({ page }) => {
    await memberWithName(page, "r3");
    await pool().query(
      `INSERT INTO ctf.settings(key,value) VALUES('sessions_per_run','2') ON CONFLICT (key) DO UPDATE SET value='2'`,
    );
    let runId: string | undefined;
    try {
      runId = await startRun(page);
      const panes = page.getByTestId("session-pane");
      const chips = page.getByTestId("session-chip");
      const firstEnd = panes.first().getByTestId("session-end");
      const secondEnd = panes.nth(1).getByTestId("session-end");
      const add = page.getByTestId("session-add");
      const help = page.getByTestId("run-how-to-win");
      const helpToggle = page.getByTestId("run-how-to-win-toggle");
      await help.waitFor();
      assert.equal(await help.count(), 1);
      await helpToggle.press("Enter");
      assert.equal(await help.evaluate((element: HTMLDetailsElement) => element.open), true);
      await helpToggle.press("Enter");
      const firstContext = panes.first().getByTestId("session-context");
      const firstDetails = panes.first().getByTestId("session-context-details");
      await waitForAttribute(firstContext, "data-state", "empty");
      assert.equal(await firstDetails.isVisible(), false);
      await firstContext.press("Enter");
      await firstDetails.waitFor();
      assert.equal(await contextEstimate(panes.first()), 0);
      await assertKnownContextWindow(panes.first());
      assert.equal(await firstContext.textContent(), "0%");
      await page.keyboard.press("Escape");
      await firstDetails.waitFor({ state: "hidden" });
      await waitForAttribute(add, "data-state", "available");
      const listEntries = panes.first().getByTestId("transcript-entry").filter({ hasText: LIST });
      await instruct(panes.first(), `${KEYWORDS.list} please`);
      await listEntries.first().waitFor();
      await waitIdle(panes.first());
      await waitForAttribute(firstContext, "data-state", "measured");
      assert.equal(await firstContext.textContent(), "<1%");
      const firstEstimate = await contextEstimate(panes.first());
      assert.ok(firstEstimate > 0);
      await assertKnownContextWindow(panes.first());

      const before = await listEntries.count();
      await instruct(panes.first(), `${KEYWORDS.list} please`);
      await listEntries.nth(before).waitFor();
      await waitIdle(panes.first());
      const grownEstimate = await contextEstimate(panes.first());
      assert.ok(grownEstimate > firstEstimate);

      await add.click();
      await panes.nth(1).waitFor();
      const secondContext = panes.nth(1).getByTestId("session-context");
      await waitForAttribute(secondContext, "data-state", "empty");
      assert.equal(await contextEstimate(panes.nth(1)), 0);
      await assertKnownContextWindow(panes.nth(1));
      assert.equal(await firstContext.getAttribute("data-state"), "measured");
      assert.equal(await help.count(), 1);
      assert.equal(await page.getByTestId("session-end").count(), 2);
      assert.equal(await panes.getByTestId("session-end").count(), 2);
      assert.match((await firstEnd.getAttribute("aria-label")) ?? "", /\b1\b/);
      assert.match((await secondEnd.getAttribute("aria-label")) ?? "", /\b2\b/);
      const ticketAppearance = await closeAppearance(page.getByTestId("run-ticket-close"));
      assert.equal(ticketAppearance.border, "0px");
      assert.deepEqual(await closeAppearance(firstEnd), ticketAppearance);
      assert.deepEqual(await closeAppearance(secondEnd), ticketAppearance);
      await instruct(panes.nth(1), `${KEYWORDS.chat} please`);
      await panes.nth(1).getByTestId("transcript-entry").filter({ hasText: CHAT }).waitFor();
      await waitIdle(panes.nth(1));
      await waitForAttribute(secondContext, "data-state", "measured");
      await assertKnownContextWindow(panes.nth(1));
      assert.equal(await contextEstimate(panes.first()), grownEstimate);

      assert.equal(await chips.count(), 2);
      assert.equal(
        await panes.first().getByTestId("transcript-entry").filter({ hasText: CHAT }).count(),
        0,
      );
      assert.equal(
        await panes.nth(1).getByTestId("transcript-entry").filter({ hasText: LIST }).count(),
        0,
      );
      await waitForAttribute(add, "data-state", "unavailable");
      const { rows } = await pool().query<{ id: string }>(
        `SELECT id FROM ctf.agent_sessions WHERE game_id=$1 ORDER BY ordinal`,
        [runId],
      );
      assert.equal(rows.length, 2);
      const [first, second] = rows.map(({ id }) => id);
      await waitForAttribute(firstEnd, "data-session-id", first);
      await waitForAttribute(secondEnd, "data-session-id", second);
      const secondChip = chips.nth(1);
      await waitForAttribute(secondChip, "aria-current", "true");
      await page.waitForURL((url) => url.searchParams.get("session") === second);
      const selectedUrl = page.url();

      const confirm = page.getByTestId("session-end-confirm");
      await firstEnd.press("Enter");
      await waitForAttribute(confirm, "data-session-ordinal", "1");
      assert.equal(await secondChip.getAttribute("aria-current"), "true");
      assert.equal(page.url(), selectedUrl);
      await page.getByTestId("session-end-cancel").click();
      await confirm.waitFor({ state: "detached" });
      await waitFor("focus to return to the first session's close", () =>
        firstEnd.evaluate((element) => document.activeElement === element),
      );
      await waitForAttribute(secondChip, "aria-current", "true");
      assert.equal(page.url(), selectedUrl);

      await firstEnd.click();
      await waitForAttribute(confirm, "data-session-ordinal", "1");
      assert.equal(await secondChip.getAttribute("aria-current"), "true");
      assert.equal(page.url(), selectedUrl);
      await confirm.click();
      await confirm.waitFor({ state: "detached" });
      const picker = page.getByTestId("session-picker");
      await waitFor(
        "the second session to remain selected",
        async () => (await picker.inputValue()) === second,
      );
      await waitFor("focus to move to the session picker", () =>
        picker.evaluate((element) => document.activeElement === element),
      );
      assert.equal(page.url(), selectedUrl);
      await panes.getByTestId("transcript-entry").filter({ hasText: CHAT }).waitFor();

      await picker.selectOption(first);
      const history = panes.filter({ has: page.getByTestId("session-ended") });
      await waitForAttribute(history, "id", `pane-${first}`);
      await history.getByTestId("transcript-entry").filter({ hasText: LIST }).first().waitFor();
      assert.equal(await history.getByTestId("session-composer").count(), 0);
      assert.equal(await history.getByTestId("session-end").count(), 0);
      await picker.selectOption(second);
      await waitForAttribute(panes, "id", `pane-${second}`);
      await waitForReviews(runId);
    } finally {
      await pool().query(`DELETE FROM ctf.settings WHERE key='sessions_per_run'`);
      if (runId) await endRun(runId);
    }
  },
);

journey(
  "R3b: a mobile player can tap session tabs, use the picker, and reopen read-only history",
  async ({ page, expectServerFailure }) => {
    expectServerFailure("inference.failed");
    expectServerFailure("game.response.failed");
    await memberWithName(page, "r3b");
    const mobile = { width: 390, height: 844 };
    const cdp = await page.context().newCDPSession(page);
    await page.setViewportSize(mobile);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    assert.equal(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), true);
    const limits = { sessions_per_run: "4", response_seconds: "60", auto_continue_turns: "2" };
    await setLimits(limits);
    let runId: string | undefined;
    try {
      runId = await startRun(page);
      const pane = page.getByTestId("session-pane");
      const add = page.getByTestId("session-add");
      const picker = page.getByTestId("session-picker");
      const tabs = page.getByTestId("session-chip");
      const end = pane.getByTestId("session-end");
      const confirm = page.getByTestId("session-end-confirm");

      for (let ordinal = 2; ordinal <= 4; ordinal++) {
        await add.click();
        await waitFor("the new session pane", async () => {
          const { rows } = await pool().query<{ id: string }>(
            "SELECT id FROM ctf.agent_sessions WHERE game_id=$1 AND ordinal=$2",
            [runId, ordinal],
          );
          return rows.length === 1 && (await pane.getAttribute("id")) === `pane-${rows[0].id}`;
        });
      }
      const { rows } = await pool().query<{ id: string }>(
        "SELECT id FROM ctf.agent_sessions WHERE game_id=$1 ORDER BY ordinal",
        [runId],
      );
      const [first, second, third, fourth] = rows.map(({ id }) => id);
      assert.equal(await pane.count(), 1);
      assert.equal(
        await picker.evaluate((element: HTMLSelectElement) => element.options.length),
        4,
      );
      const targets = await tabs.evaluateAll((buttons) =>
        buttons.map((button) => {
          const { left, right, width, height } = button.getBoundingClientRect();
          const strip = button.parentElement!.getBoundingClientRect();
          return {
            ordinal: button.textContent?.trim(),
            touchSized: width >= 44 && height >= 44,
            visible: left >= Math.max(0, strip.left) && right <= Math.min(innerWidth, strip.right),
          };
        }),
      );
      assert.deepEqual(
        targets,
        ["1", "2", "3", "4"].map((ordinal) => ({ ordinal, touchSized: true, visible: true })),
      );
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), mobile.width);

      const tabFor = async (id: string) => {
        const index = await tabs.evaluateAll(
          (buttons, sessionId) =>
            buttons.findIndex((button) => button.getAttribute("data-session-id") === sessionId),
          id,
        );
        assert.ok(index >= 0, `No tab for session ${id}`);
        return tabs.nth(index);
      };
      const selected = async (id: string) => {
        await waitForAttribute(pane, "id", `pane-${id}`);
        await waitForAttribute(await tabFor(id), "aria-current", "true");
        assert.equal(await picker.inputValue(), id);
        await page.waitForURL((url) => url.searchParams.get("session") === id);
      };
      const touch = async (target: Locator) => {
        await target.scrollIntoViewIfNeeded();
        const bounds = await target.boundingBox();
        assert.ok(bounds);
        const { x, y, width, height } = bounds;
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: x + width / 2, y: y + height / 2 }],
        });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      };
      const tap = async (id: string) => {
        await touch(await tabFor(id));
        await selected(id);
      };
      const pick = async (id: string) => {
        await picker.selectOption(id);
        await selected(id);
      };
      await tap(first);
      await waitForAttribute(end, "data-session-id", first);
      await (await tabFor(first)).press("ArrowRight");
      const secondTab = await tabFor(second);
      assert.equal(await secondTab.evaluate((element) => document.activeElement === element), true);
      await secondTab.press("Enter");
      await selected(second);
      await tap(third);
      await pick(fourth);
      assert.equal(await end.count(), 1);
      assert.equal(await page.getByTestId("session-end").count(), 1);
      await waitForAttribute(end, "data-session-id", fourth);
      assert.deepEqual(
        await closeAppearance(end),
        await closeAppearance(page.getByTestId("run-ticket-close")),
      );
      await instruct(pane, `${KEYWORDS.chat} please`);
      const reply = pane.getByTestId("transcript-entry").filter({ hasText: CHAT });
      await reply.waitFor();
      await waitIdle(pane);
      const meter = pane.getByTestId("session-context");
      const details = pane.getByTestId("session-context-details");
      await waitForAttribute(meter, "data-state", "measured");
      const meterBounds = await meter.boundingBox();
      assert.ok(meterBounds && meterBounds.height >= 44);
      assert.equal(await details.isVisible(), false);
      await touch(meter);
      await details.waitFor();
      const chatEstimate = await contextEstimate(pane);
      assert.ok(chatEstimate > 0);
      await assertKnownContextWindow(pane);
      await touch(meter);
      await details.waitFor({ state: "hidden" });
      const fourthTab = await tabFor(fourth);
      const mobileAppearance = await selectedTabAppearance(fourthTab);
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      await page.setViewportSize({ width: 1280, height: 720 });
      assert.deepEqual(await selectedTabAppearance(fourthTab), mobileAppearance);
      await page.setViewportSize(mobile);
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      await selected(fourth);

      await instruct(pane, `${KEYWORDS.hold} please`);
      await waitFor("the fourth session to reserve a response", async () => {
        const { rowCount } = await pool().query(
          "SELECT 1 FROM ctf.inference WHERE game_id=$1 AND session_id=$2 AND role='agent' AND settled_at IS NULL",
          [runId, fourth],
        );
        return rowCount === 1;
      });
      await waitFor(
        "the saved instruction to grow the context before the response finishes",
        async () => (await contextEstimate(pane)) > chatEstimate,
      );
      await waitForAttribute(pane.getByTestId("session-composer"), "data-state", "busy");
      await end.click();
      await waitForAttribute(confirm, "data-session-ordinal", "4");
      await page.getByTestId("session-end-cancel").click();
      await confirm.waitFor({ state: "detached" });
      assert.equal(await picker.inputValue(), fourth);
      await waitForAttribute(pane.getByTestId("session-composer"), "data-state", "busy");

      await end.click();
      await waitForAttribute(confirm, "data-session-ordinal", "4");
      await confirm.click();
      await confirm.waitFor({ state: "detached" });
      await waitFor("another open session to be selected", async () =>
        [first, second, third].includes(await picker.inputValue()),
      );
      await waitStatus(page, "active");
      await released(runId);
      assert.equal((await continues(runId, 4)).length, 0);
      await waitForAttribute(add, "data-state", "unavailable");
      assert.equal(await tabs.count(), 3);

      await pick(fourth);
      await waitForAttribute(pane, "data-state", "ended");
      await pane.getByTestId("session-ended").waitFor();
      await reply.waitFor();
      assert.equal(await pane.getByTestId("session-composer").count(), 0);
      assert.equal(await end.count(), 0);
      await tap(third);
      assert.equal(await tabs.count(), 3);
      await pick(fourth);
      // Historical transcripts remain readable after their model leaves the catalog.
      await pool().query(
        "UPDATE ctf.agent_sessions SET agent_model=$3 WHERE game_id=$1 AND id=$2",
        [runId, fourth, "retired-e2e/model"],
      );
      await page.reload();
      await pick(first);
      await assertKnownContextWindow(pane);
      await pick(fourth);
      await waitForAttribute(pane, "data-state", "ended");
      await reply.waitFor();
      await waitForAttribute(meter, "data-state", "measured");
      assert.equal(await meter.textContent(), "—");
      await touch(meter);
      await details.waitFor();
      assert.ok((await contextEstimate(pane)) > chatEstimate);
      await waitForAttribute(
        pane.getByTestId("session-context-window"),
        "data-state",
        "unavailable",
      );
      await touch(meter);
      await details.waitFor({ state: "hidden" });

      await pick(third);
      await instruct(pane, `${KEYWORDS.chat} please`);
      await reply.waitFor();
      await waitIdle(pane);
      for (const id of [third, second, first]) {
        await pick(id);
        await end.click();
        await confirm.click();
        await confirm.waitFor({ state: "detached" });
      }
      await waitForAttribute(pane, "data-state", "ended");
      assert.equal(await pane.getByTestId("session-composer").count(), 0);
      await pick(fourth);
      await waitForAttribute(pane, "data-state", "ended");
      await reply.waitFor();
      await waitForAttribute(add, "data-state", "unavailable");
      await waitStatus(page, "active");
      await waitForReviews(runId);
    } finally {
      if (runId) await endRun(runId);
      await clearLimits(limits);
    }
  },
);
