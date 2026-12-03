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
import { endRun, memberWithName, runScripted, startRun, waitForReviews } from "./run";
import { TASKS_TEXT } from "./sprite-files";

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
