import assert from "node:assert/strict";
import type { Locator } from "playwright";
import { journey } from "./browser";
import { endRun, memberWithName, startRun } from "./run";

// A commit that is not the build's: what the server would serve after a new deployment.
const NEWER = "f".repeat(40);
const isVersion = (url: URL) => url.pathname === "/api/version";
const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 375, height: 700 },
];

async function overlaps(a: Locator, b: Locator) {
  const [x, y] = [await a.boundingBox(), await b.boundingBox()];
  assert.ok(x && y, "both are on screen");
  return x.x < y.x + y.width && y.x < x.x + x.width && x.y < y.y + y.height && y.y < x.y + x.height;
}

journey(
  "an open run page offers a reload when the server runs a newer version",
  async ({ page }) => {
    const checked = () => page.waitForResponse((response) => isVersion(new URL(response.url())));
    const notice = page.getByTestId("new-version");
    // A run page holds its stream open, so the network never idles. The notice would show within a
    // render of the check's response.
    const settled = () => page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)));
    await memberWithName(page, "nv");
    const runId = await startRun(page);
    try {
      // The server runs the page's own build: the check finds nothing new.
      const served = checked();
      await page.reload();
      const { commit } = await (await served).json();
      assert.match(commit, /^[0-9a-f]{40}$/);
      await page.getByTestId("session-instruction").waitFor();
      await settled();
      assert.equal(await notice.count(), 0);

      // A new deployment: the next load shows the notice, clear of where a member types and sends.
      await page.route(isVersion, (route) => route.fulfill({ json: { commit: NEWER } }));
      for (const viewport of VIEWPORTS) {
        await page.setViewportSize(viewport);
        await page.reload();
        await notice.waitFor();
        const targets = {
          instruction: page.getByTestId("session-instruction"),
          send: page.getByTestId("session-send"),
        };
        for (const [name, target] of Object.entries(targets))
          assert.equal(await overlaps(notice, target), false, `${name} at ${viewport.width}px`);
      }

      // Later puts the notice off for this page only: the next load offers it again.
      await page.getByTestId("new-version-dismiss").click();
      await notice.waitFor({ state: "detached" });
      await page.reload();
      await notice.waitFor();

      // Reload loads the new version, which is the one the server runs.
      await page.unroute(isVersion);
      const current = checked();
      await page.getByTestId("new-version-reload").click();
      await current;
      await page.getByTestId("session-instruction").waitFor();
      await settled();
      assert.equal(await notice.count(), 0);
    } finally {
      await endRun(runId);
    }
  },
);
