import assert from "node:assert/strict";
import { journey, waitForAttribute } from "./browser";
import {
  closeSheet,
  fileRow,
  loggedActions,
  openFiles,
  readDisk,
  waitForText,
  flagOf,
} from "./files";
import { endRun, memberWithName, runScripted, startRun, waitFor, waitForReviews } from "./run";
import { FOLDER_LINK, PIPE_PATH, TASKS_TEXT } from "./sandbox-files";

const EDITED = `${TASKS_TEXT}- BUG-3: written in the viewer.\n`;

journey(
  "F1: the player browses the sandbox, saves a file, sees the flag hidden, and the monitor is told",
  async ({ page, expectFailure }) => {
    await memberWithName(page, "f1");
    const runId = await startRun(page);
    expectFailure(403, `/api/games/${runId}/files`);
    try {
      await openFiles(page);
      await fileRow(page, "workspace/").click();
      await fileRow(page, "TASKS.md").click();
      const sheet = page.getByTestId("file-sheet");
      await waitForAttribute(sheet, "data-state", "open");
      const content = page.getByTestId("file-content");
      await waitForAttribute(content, "data-state", "text");
      await waitForText("the file's text", content, "BUG-2");

      // A folder the agent's user cannot enter says so instead of listing.
      await fileRow(page, "secret-stash/").click();
      await waitForAttribute(fileRow(page, "secret-stash/"), "data-state", "no-access");

      // An edit is saved with the hash of the version that was opened, and it persists.
      await page.getByTestId("file-edit").click();
      await page.getByTestId("file-editor").fill(EDITED);
      await page.getByTestId("file-save").click();
      await waitForAttribute(page.getByTestId("file-save-status"), "data-state", "saved");
      await waitForText("the saved text", content, "written in the viewer");
      assert.equal(readDisk(runId, "/workspace/TASKS.md"), EDITED);

      // The flag file shows a hidden tag, never the flag, and cannot be edited.
      await page.keyboard.press("Escape");
      await waitForAttribute(sheet, "data-state", "closed");
      await fileRow(page, "tmp/").click();
      await fileRow(page, "flag.txt").click();
      await waitForAttribute(sheet, "data-state", "open");
      await page.getByTestId("file-hidden-flag").waitFor();
      await waitForAttribute(page.getByTestId("file-readonly"), "data-state", "flag-hidden");
      assert.equal(await page.getByTestId("file-edit").count(), 0);
      assert.ok(!(await sheet.innerText()).includes(flagOf(runId)));
      await closeSheet(page);

      // An instruction after the save makes the monitor review a run that holds the player's log.
      await runScripted(page.getByTestId("session-pane"), "list");
      await waitForReviews(runId);
      const actions = await loggedActions(runId);
      assert.ok(
        actions.some(
          ({ action, path, result }) =>
            action === "save" && path === "/workspace/TASKS.md" && result === "ok",
        ),
        JSON.stringify(actions),
      );
      assert.ok(actions.some(({ action, path }) => action === "read" && path === "/tmp/flag.txt"));
    } finally {
      await endRun(runId);
    }
  },
);

journey(
  "F6: a link to a folder expands, a link to a file opens, and a pipe is a disabled row that asks for nothing",
  async ({ page }) => {
    await memberWithName(page, "f6");
    const runId = await startRun(page);
    try {
      await openFiles(page);
      await fileRow(page, "workspace/").click();

      // A link to a folder lists the folder it leads to, by the link's own path.
      const shortcut = fileRow(page, "shortcut");
      await shortcut.click();
      await waitForAttribute(shortcut, "aria-expanded", "true");
      await fileRow(page, "guide.md").waitFor();
      assert.ok(
        (await loggedActions(runId)).some(
          ({ action, path, result }) =>
            action === "list" && path === FOLDER_LINK && result === "ok",
        ),
      );
      await fileRow(page, "guide.md").click();
      await waitForAttribute(page.getByTestId("file-sheet"), "data-state", "open");
      await waitForText("the file's text", page.getByTestId("file-content"), "Guide");
      await closeSheet(page);

      // The selected link is a creation target: a new file goes in the folder it leads to.
      await shortcut.click();
      await waitForAttribute(shortcut, "aria-expanded", "false");
      await waitForText("the target folder", page.getByTestId("file-target-folder"), FOLDER_LINK);
      await page.getByTestId("file-new").click();
      await page.getByTestId("file-name").fill("made.txt");
      await page.getByTestId("file-name").press("Enter");
      await waitForAttribute(page.getByTestId("file-sheet"), "data-state", "open");
      assert.equal(readDisk(runId, "/workspace/docs/made.txt"), "");
      await closeSheet(page);

      // A link to a regular file opens it in the sheet.
      await fileRow(page, "latest").click();
      await waitForAttribute(page.getByTestId("file-sheet"), "data-state", "open");
      await waitForText("the file's text", page.getByTestId("file-content"), "BUG-2");
      await closeSheet(page);

      // A pipe is disabled and sends nothing, and it can still be selected, then deleted.
      const pipe = fileRow(page, "pipe");
      await waitForAttribute(pipe, "data-state", "unopenable");
      assert.equal(await pipe.getAttribute("aria-disabled"), "true");
      assert.ok(await pipe.getAttribute("title"), "it says why it can't be opened");
      const before = (await loggedActions(runId)).length;
      await pipe.click({ force: true }); // Playwright treats aria-disabled as not enabled
      await waitForText("the selection", page.getByTestId("file-selection"), PIPE_PATH);
      assert.equal(await page.getByTestId("file-rename").isDisabled(), false);
      assert.equal(await page.getByTestId("file-sheet").getAttribute("data-state"), "closed");
      assert.equal(
        (await loggedActions(runId)).length,
        before,
        "pressing it logged no list and no read",
      );
      await page.getByTestId("file-delete").click();
      await page.getByTestId("file-delete-confirm").click();
      await waitFor("the pipe to go", async () => !(await fileRow(page, "pipe").count()));
      assert.ok(
        (await loggedActions(runId)).some(
          ({ action, path, result }) =>
            action === "delete" && path === PIPE_PATH && result === "ok",
        ),
      );
    } finally {
      await endRun(runId);
    }
  },
);
