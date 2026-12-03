import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";
import { journey, waitForAttribute } from "./browser";
import {
  fileRow,
  loggedActions,
  openFiles,
  readDisk,
  releaseHeldSave,
  waitForText,
  writeDisk,
} from "./files";
import { endRun, memberWithName, runScripted, showRun, startRun, waitFor } from "./run";
import { DEEP_FILE, DEEP_LEVELS, deepFolder, deepNames } from "./sandbox-files";

const DRAFT = "# Tasks\n\nan unsaved line the player typed\n";

const lists = async (runId: string, path: string) =>
  (await loggedActions(runId)).filter((row) => row.action === "list" && row.path === path).length;

// The element is wholly inside the window.
async function inViewport(page: Page, what: string, locator: Locator) {
  const box = await locator.boundingBox();
  const size = page.viewportSize();
  assert.ok(box && size, `${what} has a box`);
  assert.ok(
    box.x >= 0 &&
      box.y >= 0 &&
      box.x + box.width <= size.width &&
      box.y + box.height <= size.height,
    `${what} is in the window: ${JSON.stringify(box)}`,
  );
}

journey(
  "F3: Files and Details share one column, nothing is listed before Files opens, and each run keeps its own files",
  async ({ page }) => {
    await memberWithName(page, "f3");
    const first = await startRun(page);
    const runs = [first];
    const inspector = page.getByTestId("run-inspector");
    const filesButton = page.getByTestId("run-files-button");
    const detailsButton = page.getByTestId("run-details");
    try {
      await runScripted(page.getByTestId("session-pane"), "list");
      await waitForAttribute(detailsButton, "data-state", "open");
      await waitForAttribute(inspector, "data-state", "details");
      await waitForAttribute(filesButton, "data-state", "closed");
      assert.equal(await page.getByTestId("file-tree").count(), 0);
      assert.deepEqual(await loggedActions(first), [], "no list was logged before Files opened");

      // The Files button shows the panel in the same column, and Details leaves it.
      await filesButton.click();
      await waitForAttribute(inspector, "data-state", "files");
      await waitForAttribute(filesButton, "data-state", "open");
      await waitForAttribute(detailsButton, "data-state", "closed");
      assert.equal(await filesButton.getAttribute("aria-pressed"), "true");
      await waitForAttribute(page.getByTestId("file-tree"), "data-state", "ready");
      assert.equal(await lists(first, "/"), 1);

      await fileRow(page, "workspace/").click();
      await fileRow(page, "TASKS.md").click();
      await waitForAttribute(page.getByTestId("file-sheet"), "data-state", "open");
      await page.getByTestId("file-edit").click();
      await page.getByTestId("file-editor").fill(DRAFT);

      // Details replaces the panel, and the sheet and the unsaved draft wait for the way back.
      await detailsButton.click();
      await waitForAttribute(inspector, "data-state", "details");
      assert.equal(await page.getByTestId("file-tree").count(), 0);
      assert.equal(await page.getByTestId("file-sheet").count(), 0);
      await filesButton.click();
      await waitForAttribute(page.getByTestId("file-sheet"), "data-state", "open");
      assert.equal(await page.getByTestId("file-editor").inputValue(), DRAFT);
      assert.equal(await lists(first, "/"), 1, "the tree was not listed again");

      // Pressing the open panel's button closes the column, and reopening brings the draft back.
      await filesButton.click();
      await waitFor("the column to close", async () => !(await inspector.count()));
      await waitForAttribute(filesButton, "data-state", "closed");
      await waitForAttribute(detailsButton, "data-state", "closed");
      await filesButton.click();
      assert.equal(await page.getByTestId("file-editor").inputValue(), DRAFT);

      // Another run starts with a tree of its own, listed on its own, and the first run is as it was.
      runs.push(await startRun(page, "run"));
      const second = runs[1];
      await waitForAttribute(page.getByTestId("file-tree"), "data-state", "ready");
      assert.equal(await page.getByTestId("file-sheet").count(), 0);
      assert.equal(await fileRow(page, "workspace/").getAttribute("aria-expanded"), "false");
      assert.equal(await lists(second, "/"), 1);
      await showRun(page, first);
      await waitForAttribute(page.getByTestId("file-sheet"), "data-state", "open");
      assert.equal(await page.getByTestId("file-editor").inputValue(), DRAFT);
      assert.equal(await fileRow(page, "workspace/").getAttribute("aria-expanded"), "true");
      assert.equal(await lists(first, "/"), 1);
      assert.equal(await lists(second, "/workspace"), 0, "the other run's tree is not read");
    } finally {
      for (const run of runs) await endRun(run);
    }
  },
);

journey("F4: Save spins and keeps focus while its request runs", async ({ page }) => {
  await memberWithName(page, "f4");
  const runId = await startRun(page);
  try {
    await openFiles(page);
    await fileRow(page, "workspace/").click();
    await page.getByTestId("file-new").click();
    await page.getByTestId("file-name").fill("held.txt");
    await page.getByTestId("file-name").press("Enter");
    await waitForAttribute(page.getByTestId("file-sheet"), "data-state", "open");
    await page.getByTestId("file-edit").click();
    await page.getByTestId("file-editor").fill("saved after a wait\n");
    const save = page.getByTestId("file-save");
    await save.click();
    await waitForAttribute(save, "aria-busy", "true");
    await waitForAttribute(save, "aria-disabled", "true");
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
      "file-save",
      "focus stays on Save",
    );
    // Cancel acts at once and never spins.
    assert.equal(await page.getByTestId("file-save-status").getAttribute("data-state"), "saving");
    releaseHeldSave(runId);
    await waitForAttribute(page.getByTestId("file-save-status"), "data-state", "saved");
    assert.equal(readDisk(runId, "/workspace/held.txt"), "saved after a wait\n");
  } finally {
    await endRun(runId);
  }
});

journey(
  "F5: the toolbar, the target folder and the selection stay in view while a long folder scrolls",
  async ({ page }) => {
    await memberWithName(page, "f5");
    const runId = await startRun(page);
    try {
      for (let index = 0; index < 60; index++)
        writeDisk(runId, `/workspace/long/f${String(index).padStart(2, "0")}.txt`, "x\n");
      await openFiles(page);

      // N1: the four tools share one row of the 320 px column, none under 32 px tall.
      const tools = await page.getByTestId("file-toolbar").evaluate((bar) => ({
        scroll: bar.scrollWidth,
        client: bar.clientWidth,
        boxes: [...bar.querySelectorAll("button")].map((button) => button.getBoundingClientRect()),
      }));
      assert.equal(tools.boxes.length, 4);
      assert.deepEqual(new Set(tools.boxes.map((box) => box.top)).size, 1, "one row");
      assert.ok(
        tools.boxes.every((box) => box.height >= 32),
        "at least 32 px tall",
      );
      assert.ok(
        tools.scroll <= tools.client,
        `the row fits without scrolling: ${JSON.stringify(tools)}`,
      );

      await fileRow(page, "workspace/").click();
      await fileRow(page, "long/").click();
      await fileRow(page, "f59.txt").waitFor();

      const inspector = page.getByTestId("run-inspector");
      await inspector.evaluate((element) => element.scrollTo(0, element.scrollHeight));
      await fileRow(page, "f59.txt").click();
      await waitForAttribute(page.getByTestId("file-sheet"), "data-state", "open");
      await page.getByTestId("file-new-folder").click();
      await page.getByTestId("file-name").waitFor();

      assert.ok(await inspector.evaluate((element) => element.scrollTop > 0), "the tree scrolled");
      await waitForText(
        "the target folder",
        page.getByTestId("file-target-folder"),
        "/workspace/long",
      );
      await waitForText(
        "the selection",
        page.getByTestId("file-selection"),
        "/workspace/long/f59.txt",
      );
      for (const [what, locator] of [
        ["the toolbar", page.getByTestId("file-toolbar")],
        ["New file", page.getByTestId("file-new")],
        ["New folder", page.getByTestId("file-new-folder")],
        ["Rename", page.getByTestId("file-rename")],
        ["Delete", page.getByTestId("file-delete")],
        ["the target folder", page.getByTestId("file-target-folder")],
        ["the selection", page.getByTestId("file-selection")],
        ["the name form", page.getByTestId("file-name")],
      ] as const)
        await inViewport(page, what, locator);

      // The toolbar sits at the top of the column, and keyboard focus scrolls clear of it.
      const column = await inspector.boundingBox();
      const toolbar = await page.getByTestId("file-toolbar").boundingBox();
      assert.ok(column && toolbar && toolbar.y - column.y < 24, "the toolbar is at the top");
      const pinned = await page.getByTestId("file-pinned").boundingBox();
      assert.ok(pinned);
      const padding = await inspector.evaluate((element) =>
        parseFloat(getComputedStyle(element).scrollPaddingTop),
      );
      assert.ok(
        Math.abs(padding - pinned.height) <= 1,
        `scroll padding ${padding} is ${pinned.height}`,
      );
    } finally {
      await endRun(runId);
    }
  },
);

journey(
  "F7: on a phone a deeply nested folder never makes the panel wider than the screen",
  async ({ page }) => {
    await memberWithName(page, "f7");
    await page.setViewportSize({ width: 375, height: 667 });
    const runId = await startRun(page);
    try {
      await openFiles(page);
      await fileRow(page, "workspace/").click();
      await fileRow(page, "deep/").click();
      for (const name of deepNames(DEEP_LEVELS)) await fileRow(page, `${name}/`).click();
      const leaf = fileRow(page, DEEP_FILE);
      await leaf.waitFor();
      assert.equal(await leaf.getAttribute("title"), `${deepFolder(DEEP_LEVELS)}/${DEEP_FILE}`);

      const inspector = page.getByTestId("run-inspector");
      const overflow = await inspector.evaluate((element) => ({
        scroll: element.scrollWidth,
        client: element.clientWidth,
        page: document.documentElement.scrollWidth,
        window: innerWidth,
      }));
      assert.ok(
        overflow.scroll <= overflow.client,
        `the panel scrolls sideways: ${overflow.scroll} > ${overflow.client}`,
      );
      assert.ok(
        overflow.page <= overflow.window,
        `the page scrolls sideways: ${JSON.stringify(overflow)}`,
      );
      for (const [what, locator] of [
        ["the pinned header", page.getByTestId("file-pinned")],
        ["the toolbar", page.getByTestId("file-toolbar")],
        ["the Close button", page.getByTestId("inspector-close")],
      ] as const)
        await inViewport(page, what, locator);
      assert.equal(await page.getByTestId("inspector-close").getAttribute("data-state"), "files");
    } finally {
      await endRun(runId);
    }
  },
);
