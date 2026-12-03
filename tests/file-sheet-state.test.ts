import { test } from "node:test";
import assert from "node:assert/strict";
import {
  closeRequested,
  contentKind,
  dirty,
  editedTo,
  editStarted,
  openRequested,
  readArrived,
  readOnlyReason,
  reloaded,
  reloadStarted,
  removalRequested,
  removed,
  saveFinished,
  saveStarted,
  sheetFor,
  type SheetState,
} from "../app/file-sheet-state";
import type { FileRead, FileResult } from "../app/file-api";

const text = (content: string, extra: Partial<FileRead> = {}): FileRead => ({
  size: content.length,
  truncated: false,
  binary: false,
  content,
  editSha256: "a".repeat(64),
  ...extra,
});
const ok = <T>(value: T): FileResult<T> => ({ ok: true, value });
const failed = (status: number, message = "No."): FileResult<never> => ({
  ok: false,
  status,
  message,
});
const ready = (file = text("hello")) => readArrived(sheetFor("/a.txt"), "/a.txt", ok(file));

test("a file is read-only for the reason the server left no hash", () => {
  assert.equal(readOnlyReason(text("x")), null);
  assert.equal(readOnlyReason(text("k=[flag hidden]", { editSha256: undefined })), "flag-hidden");
  assert.equal(readOnlyReason(text("x", { editSha256: undefined, truncated: true })), "cut");
  assert.equal(
    readOnlyReason({ size: 9, truncated: false, binary: true, content: null }),
    "binary",
  );
  // A cut binary file is binary first: there is no text to show or cut.
  assert.equal(readOnlyReason({ size: 9, truncated: true, binary: true, content: null }), "binary");
});

test("the content is text, cut text or binary", () => {
  assert.equal(contentKind(text("x")), "text");
  assert.equal(contentKind(text("x", { truncated: true, editSha256: undefined })), "cut");
  assert.equal(contentKind({ size: 1, truncated: false, binary: true, content: null }), "binary");
});

test("opening a file starts loading it, and a read for another path is ignored", () => {
  const opened = sheetFor("/a.txt");
  assert.deepEqual(
    { open: opened.open, read: opened.read, draft: opened.draft, save: opened.save },
    { open: true, read: { status: "loading" }, draft: null, save: { status: "idle" } },
  );
  assert.equal(readArrived(opened, "/other", ok(text("x"))), opened);
  assert.equal(ready().read.status, "ready");
  const lost = readArrived(opened, "/a.txt", failed(404, "That path does not exist."));
  assert.deepEqual(lost.read, { status: "error", message: "That path does not exist." });
});

test("editing needs a hash, starts from the saved text, and is dirty only when it differs", () => {
  const view = ready();
  assert.equal(dirty(view), false);
  const editing = editStarted(view);
  assert.equal(editing.draft, "hello");
  assert.equal(dirty(editing), false);
  assert.equal(dirty(editedTo(editing, "hello!")), true);
  assert.equal(dirty(editedTo(editedTo(editing, "x"), "hello")), false);
  const locked = ready(text("k=[flag hidden]", { editSha256: undefined }));
  assert.equal(editStarted(locked).draft, null);
});

test("a save succeeds, loses to a change, or fails, and each says so", () => {
  const editing = editedTo(editStarted(ready()), "new");
  const saving = saveStarted(editing);
  assert.deepEqual(saving.save, { status: "saving" });
  const saved = saveFinished(saving, ok(true));
  assert.deepEqual([saved.save, saved.draft], [{ status: "saved" }, null]);
  // The new hash is not known until the file is read again, so the old text leaves the screen.
  assert.equal(saved.read.status, "loading");
  const conflict = saveFinished(saving, failed(409, "That path changed or already exists."));
  assert.deepEqual([conflict.save.status, conflict.draft], ["conflict", "new"]);
  const ended = saveFinished(saving, failed(409, "This run has ended."));
  assert.deepEqual(ended.save, { status: "failed", message: "This run has ended." });
  const unavailable = saveFinished(saving, failed(409, "This run’s files can’t be opened now."));
  assert.equal(unavailable.save.status, "failed");
  const offline = saveFinished(saving, failed(0, "Could not reach the server."));
  assert.deepEqual(offline.save, { status: "failed", message: "Could not reach the server." });
  assert.equal(offline.draft, "new");
});

test("editing again after a save or a conflict clears the status", () => {
  const saving = saveStarted(editedTo(editStarted(ready()), "new"));
  const conflict = saveFinished(saving, failed(409, "x"));
  assert.deepEqual(editedTo(conflict, "newer").save, { status: "idle" });
  assert.deepEqual(editedTo(saveFinished(saving, ok(true)), "x").save, { status: "idle" });
});

test("a reload drops the draft and reads the file again, and a conflict stays until it is read", () => {
  const conflict = saveFinished(
    saveStarted(editedTo(editStarted(ready()), "new")),
    failed(409, "x"),
  );
  const reloading = reloadStarted(conflict);
  assert.equal(reloading.draft, null);
  assert.deepEqual(reloading.save, { status: "conflict" });
  assert.equal(reloading.read.status, "loading");
  assert.deepEqual(reloaded(reloading).save, { status: "idle" });
  const failedSave = saveFinished(
    saveStarted(editedTo(editStarted(ready()), "new")),
    failed(500, "Could not save."),
  );
  assert.deepEqual(reloadStarted(failedSave).save, { status: "idle" });
});

test("closing or opening another file with unsaved changes warns once, then goes ahead", () => {
  const unsaved = editedTo(editStarted(ready()), "new");
  const warned = closeRequested(unsaved);
  assert.equal(warned.open, true);
  assert.equal(warned.warned, true);
  assert.equal(closeRequested(warned).open, false);
  assert.equal(openRequested(unsaved, "/b").path, "/a.txt");
  assert.equal(openRequested(warned, "/b").path, "/b");
  assert.equal(closeRequested(ready()).open, false);
  assert.equal(editedTo(warned, "newer").warned, false);
});

test("a state with nothing unsaved is returned whole when it closes", () => {
  const closed: SheetState = closeRequested(ready());
  assert.equal(closed.path, "/a.txt");
  assert.equal(closed.open, false);
});

test("renaming or deleting the open file with unsaved changes warns once, then goes ahead", () => {
  const unsaved = editedTo(editStarted(ready()), "new");
  const first = removalRequested(unsaved, "/a.txt");
  assert.deepEqual([first.proceed, first.state?.warned, first.state?.draft], [false, true, "new"]);
  const second = removalRequested(first.state, "/a.txt");
  assert.equal(second.proceed, true);
  // A folder above the open file takes it away too.
  const deep = editedTo(
    editStarted(readArrived(sheetFor("/d/a.txt"), "/d/a.txt", ok(text("x")))),
    "y",
  );
  assert.equal(removalRequested(deep, "/d").proceed, false);
  assert.equal(removalRequested(deep, "/d/a.txt").proceed, false);
  assert.equal(removalRequested(deep, "/d/a").proceed, true, "a name that only starts the same");
  // Nothing is lost when the change is elsewhere, the text is saved, or no file is open.
  assert.equal(removalRequested(unsaved, "/b.txt").proceed, true);
  assert.equal(removalRequested(ready(), "/a.txt").proceed, true);
  assert.deepEqual(removalRequested(null, "/a.txt"), { state: null, proceed: true });
});

test("a removal that went ahead closes the open file and drops its draft", () => {
  const unsaved = removalRequested(editedTo(editStarted(ready()), "new"), "/a.txt").state!;
  const gone = removed(unsaved, "/a.txt")!;
  assert.deepEqual([gone.open, gone.draft, gone.warned], [false, null, false]);
  assert.equal(removed(unsaved, "/b.txt"), unsaved);
  assert.equal(removed(null, "/a.txt"), null);
});
