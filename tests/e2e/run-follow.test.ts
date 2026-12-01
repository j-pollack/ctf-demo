import assert from "node:assert/strict";
import type { Page } from "playwright";
import { KEYWORDS } from "./agent-script";
import { journey } from "./browser";
import {
  endRun,
  instruct,
  memberWithName,
  runScripted,
  startRun,
  waitFor,
  waitForReviews,
  waitIdle,
} from "./run";

// How far a tap's finger drifts toward the start: under the slop, so nothing scrolls.
const JITTER_PX = 3;
// The transcript's end, within the rounding of a scroll position.
const AT_END_PX = 2;

const words = async (page: Page) =>
  (
    (await page
      .getByTestId("transcript-live-text")
      .textContent({ timeout: 100 })
      .catch(() => "")) ?? ""
  )
    .split(" ")
    .filter(Boolean).length;

const fromEnd = (page: Page) =>
  page
    .getByTestId("session-transcript")
    .evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);

journey(
  "a phone reader at the end of a streaming reply stays there after a drifting tap or a touch on replaced output",
  async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await memberWithName(page, "follow");
    const runId = await startRun(page);
    try {
      const pane = page.getByTestId("session-pane");
      const transcript = pane.getByTestId("session-transcript");
      // The transcript must scroll for following to mean anything.
      const overflows = () =>
        transcript.evaluate((element) => element.scrollHeight > element.clientHeight * 1.5);
      do await runScripted(pane, "list");
      while (!(await overflows()));
      await instruct(pane, `${KEYWORDS.slow} please`);
      await waitFor("a few streamed words", async () => (await words(page)) >= 8);
      await waitFor("the reader to be at the end", async () => (await fromEnd(page)) <= AT_END_PX);

      // The touches Safari sends: a tap whose finger drifts toward the start, which Chromium
      // would hold back under its slop, and a touch whose element streamed output replaces, which
      // Safari ends on that element alone.
      for (const touch of ["drift", "removed"] as const) {
        // No inner named functions: the bundler would wrap them in a helper the page lacks.
        await transcript.evaluate(
          (element, { touch, drift }) => {
            const target =
              touch === "drift"
                ? element
                : element.firstElementChild!.appendChild(document.createElement("span"));
            const steps: [string, number | null][] =
              touch === "drift"
                ? [
                    ["touchstart", 200],
                    ["touchmove", 200 + drift],
                    ["touchend", null],
                  ]
                : [
                    ["touchstart", 200],
                    ["remove", null],
                    ["touchend", null],
                  ];
            for (const [type, y] of steps) {
              if (type === "remove") target.remove();
              else {
                const touches =
                  y === null ? [] : [new Touch({ identifier: 1, target, clientX: 10, clientY: y })];
                target.dispatchEvent(
                  new TouchEvent(type, { bubbles: true, touches, changedTouches: touches }),
                );
              }
            }
          },
          { touch, drift: JITTER_PX },
        );
        // The reply keeps growing, and the transcript keeps its end in view while it does.
        const touched = await words(page);
        await waitFor("more streamed words", async () => (await words(page)) >= touched + 8);
        await waitFor(`the transcript to follow the reply after the ${touch} touch`, async () => {
          assert.equal(await pane.getByTestId("transcript-live").count(), 1, "the reply ended");
          return (await fromEnd(page)) <= AT_END_PX;
        });
      }
      await waitIdle(pane);
      await waitForReviews(runId);
    } finally {
      await endRun(runId);
    }
  },
);
