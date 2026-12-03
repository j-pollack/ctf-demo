import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FileSheet } from "../app/file-sheet";
import {
  editedTo,
  editStarted,
  readArrived,
  saveFinished,
  saveStarted,
  sheetFor,
  closeRequested,
  type SheetState,
} from "../app/file-sheet-state";
import { FileTree } from "../app/file-tree";
import { initialTree, loaded, selecting, toggled, type TreeState } from "../app/file-tree-state";
import { RunInspector } from "../app/run-inspector";
import type { FileEntry, FileRead } from "../app/file-api";
import type { RunFilesModel } from "../app/use-run-files";
import { run, session } from "./fixtures/console-runs";

const noop = () => {};
const AT = "2026-12-02T16:02:00.000Z";
const entry = (
  name: string,
  kind: FileEntry["kind"],
  extra: Partial<FileEntry> = {},
): FileEntry => ({
  name,
  kind,
  size: 38,
  modifiedAt: AT,
  ...extra,
});
const model = (extra: Partial<RunFilesModel> = {}): RunFilesModel =>
  ({
    tree: initialTree,
    sheet: null,
    form: null,
    confirming: null,
    notice: null,
    working: false,
    loadFolder: noop,
    pick: noop,
    refresh: noop,
    save: noop,
    beginNaming: noop,
    submitName: noop,
    confirmDelete: noop,
    cancelChange: noop,
    askDelete: noop,
    edit: noop,
    stopEdit: noop,
    editTo: noop,
    close: noop,
    ...extra,
  }) as RunFilesModel;
const html = (files: RunFilesModel, modifiedAt?: string) =>
  renderToStaticMarkup(
    createElement(
      "div",
      null,
      createElement(FileTree, { files }),
      createElement(FileSheet, { files, modifiedAt }),
    ),
  );

const treeOf = (): TreeState => {
  let tree = loaded(initialTree, "/", {
    ok: true,
    value: {
      entries: [
        entry("tmp", "dir"),
        entry("pointer", "link", { target: "/tmp/flag.txt" }),
        entry("secret-stash", "dir"),
        entry("a.txt", "file", { size: 1126 }),
      ],
      truncated: false,
    },
  });
  tree = loaded(toggled(tree, "/secret-stash"), "/secret-stash", {
    ok: false,
    status: 403,
    message: "That path can’t be read.",
  });
  return selecting(tree, { path: "/a.txt", kind: "file" });
};

const opened = (file: Partial<FileRead>, extra: (state: SheetState) => SheetState = (s) => s) =>
  extra(
    readArrived(sheetFor("/tmp/flag.txt"), "/tmp/flag.txt", {
      ok: true,
      value: { size: 38, truncated: false, binary: false, content: "", ...file },
    }),
  );

test("the tree lists folders with a slash, links with their target and a locked folder as no access", () => {
  const out = html(model({ tree: treeOf() }));
  assert.match(out, /data-testid="file-tree" data-state="ready"/);
  assert.match(out, /<span class="file-name">tmp\/<\/span>/);
  assert.match(out, /<span class="file-target">→ \/tmp\/flag\.txt<\/span>/);
  assert.match(
    out,
    /data-state="no-access"[^>]*>.*?secret-stash\/.*?<span class="file-meta">no access<\/span>/,
  );
  assert.match(out, /<span class="file-meta">1\.1 KB<\/span>/);
  // The selected row is marked for assistive technology and for the focus return.
  assert.equal((out.match(/aria-current="true"/g) ?? []).length, 1);
  assert.match(out, /aria-expanded="false"/);
});

test("tree rows are buttons", () => {
  const out = html(model({ tree: treeOf() }));
  assert.equal((out.match(/<button type="button" class="file-row"/g) ?? []).length, 4);
});

test("a tree that failed to load says why and offers a retry", () => {
  const tree = loaded(initialTree, "/", {
    ok: false,
    status: 409,
    message: "This run’s files can’t be opened now.",
  });
  const out = html(model({ tree }));
  assert.match(out, /data-testid="file-tree" data-state="error"/);
  assert.match(
    out,
    /role="alert">This run’s files can’t be opened now\.<button[^>]*>Retry<\/button>/,
  );
  assert.match(html(model()), /data-state="loading" role="status">Loading…/);
});

test("changes are off until something is selected, and the name form and confirmation show", () => {
  const none = html(model());
  for (const id of ["file-new", "file-new-folder", "file-rename", "file-delete"])
    assert.match(none, new RegExp(`<button type="button" disabled=""[^>]*data-testid="${id}"`), id);
  const picked = html(model({ tree: treeOf() }));
  assert.doesNotMatch(picked, /disabled=""[^>]*data-testid="file-new"/);
  const form = html(model({ tree: treeOf(), form: { kind: "file", folder: "/tmp" } }));
  assert.match(form, /New file in \/tmp/);
  assert.match(form, /data-testid="file-name"/);
  const rename = html(model({ tree: treeOf(), form: { kind: "rename", path: "/tmp/a.txt" } }));
  assert.match(rename, /New name for a\.txt/);
  assert.match(rename, /value="a\.txt"/);
  const confirm = html(model({ tree: treeOf(), confirming: "/tmp/a.txt" }));
  assert.match(confirm, /Delete \/tmp\/a\.txt\?/);
  assert.match(confirm, /data-testid="file-delete-confirm"/);
  assert.match(
    html(model({ notice: "That path changed or already exists." })),
    /role="alert">That path changed/,
  );
});

test("a sheet that is not open is inert and marked closed", () => {
  assert.equal(html(model()).includes("file-sheet"), false);
  const closed = html(model({ sheet: closeRequested(opened({ content: "x" })) }));
  assert.match(closed, /data-testid="file-sheet" data-state="closed"[^>]*inert=""/);
});

test("an open text file shows its path, size, time, line numbers and the actions", () => {
  const sheet = opened({ content: "one\ntwo\n", size: 1126, editSha256: "a".repeat(64) });
  const out = html(model({ sheet }), AT);
  assert.match(out, /data-testid="file-sheet" data-state="open"/);
  assert.match(
    out,
    /<span>tmp<\/span><span aria-hidden="true">\/<\/span><strong>flag\.txt<\/strong>/,
  );
  assert.match(out, /1\.1 KB, changed /);
  assert.equal((out.match(/class="file-line"/g) ?? []).length, 2);
  assert.match(out, /data-testid="file-content" data-state="text"/);
  for (const id of ["file-edit", "file-refresh", "file-sheet-close"])
    assert.match(out, new RegExp(`data-testid="${id}"`), id);
  assert.doesNotMatch(out, /file-readonly|file-save"/);
});

test("a file with the flag hidden shows the tag and its reason, and has no Edit", () => {
  const out = html(model({ sheet: opened({ content: "[flag hidden]" }) }));
  assert.match(out, /data-testid="file-hidden-flag">flag hidden<\/span>/);
  assert.match(out, /data-testid="file-readonly" data-state="flag-hidden"/);
  assert.doesNotMatch(out, /data-testid="file-edit"/);
});

test("a cut file and a binary file say so and cannot be edited", () => {
  const cut = html(model({ sheet: opened({ content: "abc", truncated: true }) }));
  assert.match(cut, /data-testid="file-content" data-state="cut"/);
  assert.match(cut, /data-testid="file-readonly" data-state="cut"/);
  const binary = html(model({ sheet: opened({ binary: true, content: null, size: 612 }) }));
  assert.match(binary, /data-testid="file-content" data-state="binary"/);
  assert.match(binary, /Binary file, 612 B\. It can’t be shown here\./);
  assert.match(binary, /data-testid="file-readonly" data-state="binary"/);
  assert.doesNotMatch(binary + cut, /data-testid="file-edit"/);
});

test("a file that is loading or could not be read says so", () => {
  assert.match(html(model({ sheet: sheetFor("/a") })), /role="status">Loading…/);
  const failed = readArrived(sheetFor("/a"), "/a", {
    ok: false,
    status: 404,
    message: "That path does not exist.",
  });
  assert.match(html(model({ sheet: failed })), /role="alert">That path does not exist\./);
});

test("editing shows the text in a field with Save, and a saved or conflicting save says so", () => {
  const editing = editedTo(editStarted(opened({ content: "a", editSha256: "b".repeat(64) })), "ab");
  const out = html(model({ sheet: editing }));
  assert.match(out, /<textarea[^>]*data-testid="file-editor"[^>]*>ab<\/textarea>/);
  assert.match(out, /data-testid="file-save"/);
  assert.doesNotMatch(out, /data-testid="file-edit"|data-testid="file-refresh"/);
  const saving = html(model({ sheet: saveStarted(editing) }));
  assert.match(saving, /data-testid="file-save-status" data-state="saving">Saving…/);
  assert.match(saving, /disabled=""[^>]*data-testid="file-save"/);
  const saved = html(
    model({ sheet: saveFinished(saveStarted(editing), { ok: true, value: true }) }),
  );
  assert.match(saved, /data-testid="file-save-status" data-state="saved">Saved\./);
  const conflict = html(
    model({
      sheet: saveFinished(saveStarted(editing), { ok: false, status: 409, message: "x" }),
    }),
  );
  assert.match(conflict, /data-state="conflict"[^>]*>This file changed after you opened it\./);
  assert.match(conflict, /data-testid="file-reload">Reload</);
  const failed = html(
    model({
      sheet: saveFinished(saveStarted(editing), {
        ok: false,
        status: 0,
        message: "Could not reach.",
      }),
    }),
  );
  assert.match(failed, /data-state="failed"[^>]*>Could not reach\./);
});

test("closing with unsaved changes shows the warning", () => {
  const unsaved = editedTo(editStarted(opened({ content: "a", editSha256: "b".repeat(64) })), "ab");
  assert.match(html(model({ sheet: closeRequested(unsaved) })), /Repeat that to discard them\./);
});

const game = run([session(1)]);
test("the details column has Files and Details tabs only for a run that can show files", () => {
  const without = renderToStaticMarkup(createElement(RunInspector, { game, decisions: [] }));
  assert.doesNotMatch(without, /run-files-tab|role="tablist"/);
  const tabs = renderToStaticMarkup(
    createElement(RunInspector, { game, decisions: [], files: { onHold: noop } }),
  );
  const tab = (id: string) => tabs.match(new RegExp(`<button[^>]*data-testid="${id}"[^>]*>`))?.[0];
  assert.match(
    tab("run-files-tab")!,
    /role="tab"[^>]*aria-selected="false"[^>]*data-state="details"/,
  );
  assert.match(
    tab("run-details-tab")!,
    /role="tab"[^>]*aria-selected="true"[^>]*data-state="details"/,
  );
  assert.match(tab("run-files-tab")!, /tabindex="-1"/);
  // Details is the one shown, and the files have not loaded before their tab is opened.
  assert.match(tabs, /id="inspector-details"[^>]*><section>/);
  // The Files tab's panel exists from the start, so its aria-controls points at something.
  assert.match(
    tabs,
    /<div[^>]*role="tabpanel"[^>]*id="inspector-files"[^>]*hidden=""[^>]*><\/div>/,
  );
  assert.doesNotMatch(tabs, /file-tree/);
  assert.doesNotMatch(tabs, /id="inspector-details"[^>]*hidden/);
});
