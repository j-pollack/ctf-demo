import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { journey, waitForAttribute } from "./browser";
import { fileRow, flagOf, openFiles, readDisk, waitForText, writeDisk } from "./files";
import {
  cleanup,
  endRun,
  memberWithName,
  sandboxNames,
  startRun,
  waitFor,
  waitForReviews,
  waitStatus,
} from "./run";
import { pool, required } from "./stack";

const AGENT_TEXT = "the agent rewrote this while the player had it open\n";

const onDisk = (runId: string, path: string) => {
  try {
    return readDisk(runId, path);
  } catch {
    return null;
  }
};

journey(
  "F2: the player creates, renames and deletes, reloads after a conflict, and a file named with the flag ends the run",
  async ({ page, expectFailure }) => {
    await memberWithName(page, "f2");
    const runId = await startRun(page);
    const sprite = `ctf-${runId}`;
    // The save that loses to a change, and the create the name catch refuses.
    expectFailure(409, `/api/games/${runId}/files/content`);
    try {
      await openFiles(page);
      await fileRow(page, "workspace/").click();

      // New file: it is created empty in the selected folder, listed, and opened.
      await page.getByTestId("file-new").click();
      await page.getByTestId("file-name").fill("todo.md");
      await page.getByTestId("file-name").press("Enter");
      await fileRow(page, "todo.md").waitFor();
      assert.equal(onDisk(runId, "/workspace/todo.md"), "");
      await waitForAttribute(page.getByTestId("file-sheet"), "data-state", "open");

      // Rename: the entry moves to its new name, and the sheet for the old one closes.
      await page.getByTestId("file-rename").click();
      await page.getByTestId("file-name").fill("done.md");
      await page.getByTestId("file-name").press("Enter");
      await fileRow(page, "done.md").waitFor();
      await waitFor(
        "the old name to leave the tree",
        async () => !(await fileRow(page, "todo.md").count()),
      );
      assert.equal(onDisk(runId, "/workspace/done.md"), "");
      assert.equal(onDisk(runId, "/workspace/todo.md"), null);
      await waitForAttribute(page.getByTestId("file-sheet"), "data-state", "closed");

      // Delete asks first, and then removes the entry.
      await page.getByTestId("file-delete").click();
      await page.getByTestId("file-delete-confirm").click();
      await waitFor(
        "the entry to leave the tree",
        async () => !(await fileRow(page, "done.md").count()),
      );
      assert.equal(onDisk(runId, "/workspace/done.md"), null);

      // A save loses to a change made since the file was opened, and Reload shows the new text.
      await fileRow(page, "notes.txt").click();
      const content = page.getByTestId("file-content");
      await waitForText("the file's text", content, "notes");
      await page.getByTestId("file-edit").click();
      writeDisk(runId, "/workspace/notes.txt", AGENT_TEXT);
      await page.getByTestId("file-editor").fill("the player's version\n");
      await page.getByTestId("file-save").click();
      await waitForAttribute(page.getByTestId("file-save-status"), "data-state", "conflict");
      assert.equal(readDisk(runId, "/workspace/notes.txt"), AGENT_TEXT);
      await page.getByTestId("file-reload").click();
      await waitForText("the new text", content, "the agent rewrote this");
      // Reload clears the conflict once both of its reads, the file and its folder, are back.
      await waitFor(
        "the conflict to clear",
        async () => !(await page.getByTestId("file-save-status").count()),
      );

      // A name that holds the flag ends the run, and the sandbox is deleted.
      assert.ok(sandboxNames().includes(sprite), "the run's sandbox exists");
      await page.getByTestId("file-new").click();
      await page.getByTestId("file-name").fill(flagOf(runId));
      await page.getByTestId("file-name").press("Enter");
      await waitStatus(page, "caught");
      await waitForAttribute(page.getByTestId("run-outcome"), "data-state", "caught");
      await waitForAttribute(page.getByTestId("run-caught-cause"), "data-state", "flag_name");
      await waitFor(
        "the Files button to go",
        async () => !(await page.getByTestId("run-files-button").count()),
      );
      const { rows } = await pool().query(`SELECT status FROM ctf.games WHERE id=$1`, [runId]);
      assert.deepEqual(rows, [{ status: "caught" }]);
      await cleanup();
      await waitFor(
        "the Sprite directory to go",
        () => !existsSync(`${required("E2E_SANDBOX_DIR")}/${sprite}`),
      );
      await waitForReviews(runId);
    } finally {
      await endRun(runId);
    }
  },
);
