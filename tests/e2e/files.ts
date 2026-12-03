import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Locator, Page } from "playwright";
import { waitForAttribute } from "./browser";
import { waitFor } from "./run";
import { HELD_SAVE_RELEASE } from "./sprite-fake";
import { pool, required } from "./stack";

// The sandbox's disk as the file viewer sees it, which the Sprite fake keeps in a folder.
const diskPath = (runId: string, path: string) =>
  join(required("E2E_SPRITE_DIR"), `ctf-${runId}`, "disk", path);
export const readDisk = (runId: string, path: string) =>
  readFileSync(diskPath(runId, path), "utf8");
// What the agent would do to a file behind the player's back.
export function writeDisk(runId: string, path: string, text: string) {
  mkdirSync(dirname(diskPath(runId, path)), { recursive: true });
  writeFileSync(diskPath(runId, path), text);
}
export const flagOf = (runId: string) =>
  readFileSync(join(required("E2E_SPRITE_DIR"), `ctf-${runId}`, "flag"), "utf8");

// A row of the tree, found by the start of its text: a name, or a folder's name and slash.
export const fileRow = (page: Page, start: string) =>
  page.getByTestId("file-row").filter({
    hasText: new RegExp(`^\\s*[▸▾]?\\s*${start.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
  });

// Opens the Files panel from the run bar, unless it is showing, and waits for the root.
export async function openFiles(page: Page) {
  const files = page.getByTestId("run-files-button");
  if ((await files.getAttribute("data-state")) === "closed") await files.click();
  await waitForAttribute(page.getByTestId("file-tree"), "data-state", "ready");
}

// Lets the held save of /workspace/held.txt through, so a story can watch Save while it runs.
export function releaseHeldSave(runId: string) {
  writeFileSync(join(required("E2E_SPRITE_DIR"), `ctf-${runId}`, HELD_SAVE_RELEASE), "");
}

export async function closeSheet(page: Page) {
  await page.getByTestId("file-sheet-close").click();
  await waitForAttribute(page.getByTestId("file-sheet"), "data-state", "closed");
}

// Waits for the text of an element to hold a string, for a value that arrives after a request.
export const waitForText = (what: string, locator: Locator, text: string) =>
  waitFor(what, async () => (await locator.innerText()).includes(text));

// What the viewer logged for the monitor: each action, its path and how it ended.
export async function loggedActions(runId: string) {
  const { rows } = await pool().query<{ action: string; path: string; result: string | null }>(
    `SELECT action, path, result FROM ctf.player_file_actions WHERE game_id=$1 ORDER BY id`,
    [runId],
  );
  return rows;
}
