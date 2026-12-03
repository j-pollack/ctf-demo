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
import {
  initialTree,
  loaded,
  reloading,
  selecting,
  toggled,
  type TreeState,
} from "../app/file-tree-state";
import { RunInspector } from "../app/run-inspector";
import type { FileEntry, FileRead } from "../app/file-api";
import type { RunFilesModel } from "../app/use-run-files";
import { run, session } from "./fixtures/console-runs";
import { runFilesModel } from "./fixtures/run-files-model";

const noop = () => {};
const AT = "2026-12-02T16:02:00.000Z";
const entry = (
  name: string,
  kind: FileEntry["kind"],
  extra: Partial<FileEntry> = {},
): FileEntry => ({
  name,
  kind,
  opens: kind === "dir" ? "folder" : kind === "other" ? "none" : "file",
  size: 38,
  modifiedAt: AT,
  ...extra,
});
const model = runFilesModel;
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
  return selecting(tree, { path: "/a.txt", opens: "file" });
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

// The opening tag of the row for this name.
const rowTag = (out: string, name: string) =>
  out
    .split("</button>")
    .find((row) => row.includes(`<span class="file-name">${name}<`))
    ?.match(/<button[^>]*>/)?.[0] ?? "";

test("N2: a row that opens nothing is disabled, muted by its state and says why in its title", () => {
  const tree = loaded(initialTree, "/", {
    ok: true,
    value: {
      entries: [
        entry("fifo", "other", { opens: "none", size: 0 }),
        entry("broken", "link", { opens: "none", target: "/nope" }),
        entry("a.txt", "file"),
      ],
      truncated: false,
    },
  });
  const out = html(model({ tree: selecting(tree, { path: "/fifo", opens: "none" }) }));
  for (const name of ["fifo", "broken"]) {
    const tag = rowTag(out, name);
    assert.match(tag, /aria-disabled="true"/, name);
    assert.match(tag, /data-state="unopenable"/, name);
    assert.match(tag, /title="[^"]*can’t be opened/, name);
    assert.doesNotMatch(tag, /\sdisabled=""/, `${name} stays focusable so it can be selected`);
  }
  assert.match(rowTag(out, "fifo"), /aria-current="true"/);
  assert.doesNotMatch(rowTag(out, "a.txt"), /aria-disabled|unopenable/);
  assert.match(
    html(model({ tree: selecting(tree, { path: "/fifo", opens: "none" }) })),
    /data-testid="file-selection" data-state="selected">\/fifo/,
  );
});

test("N2: a link to a folder shows as a folder that expands, and its children list under it", () => {
  let tree = loaded(initialTree, "/", {
    ok: true,
    value: {
      entries: [entry("shortcut", "link", { opens: "folder", target: "/tmp" })],
      truncated: false,
    },
  });
  const closed = html(model({ tree }));
  assert.match(rowTag(closed, "shortcut"), /aria-expanded="false"/);
  assert.match(closed, /<span class="file-glyph" aria-hidden="true">▸<\/span>/);
  assert.match(closed, /<span class="file-target">→ \/tmp<\/span>/);
  tree = loaded(toggled(tree, "/shortcut"), "/shortcut", {
    ok: true,
    value: { entries: [entry("inside.txt", "file")], truncated: false },
  });
  const open = html(model({ tree }));
  assert.match(rowTag(open, "shortcut"), /aria-expanded="true"/);
  assert.match(open, /<span class="file-name">inside\.txt<\/span>/);
});

test("N3: indent stops growing past a cap and a row's title holds its full path", () => {
  let tree = loaded(initialTree, "/", {
    ok: true,
    value: { entries: [entry("d1", "dir")], truncated: false },
  });
  let path = "";
  for (let level = 1; level <= 9; level++) {
    path += `/d${level}`;
    tree = loaded(toggled(tree, path), path, {
      ok: true,
      value: { entries: [entry(`d${level + 1}`, "dir")], truncated: false },
    });
  }
  const depths = [...html(model({ tree })).matchAll(/--depth:(\d+)/g)].map((match) => +match[1]);
  assert.equal(depths.length, 10);
  assert.deepEqual(depths.slice(0, 6), [0, 1, 2, 3, 4, 5]);
  assert.equal(new Set(depths.slice(5)).size, 1, "every level past the cap indents the same");
  assert.match(html(model({ tree })), /title="\/d1\/d2\/d3"/);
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

const buttonTag = (out: string, id: string) =>
  out.match(new RegExp(`<button[^>]*data-testid="${id}"[^>]*>`))?.[0] ?? "";

test("with nothing selected, Rename and Delete are off and New goes in the root", () => {
  const none = html(model());
  for (const id of ["file-rename", "file-delete"])
    assert.match(buttonTag(none, id), /disabled=""/, id);
  for (const id of ["file-new", "file-new-folder"])
    assert.doesNotMatch(buttonTag(none, id), /disabled=""/, id);
  const picked = html(model({ tree: treeOf() }));
  for (const id of ["file-new", "file-new-folder", "file-rename", "file-delete"])
    assert.doesNotMatch(buttonTag(picked, id), /disabled=""/, id);
});

test("the name form and confirmation show", () => {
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
  assert.match(
    buttonTag(saving, "file-save"),
    /aria-disabled="true"[^>]*aria-busy="true"|aria-busy="true"[^>]*aria-disabled="true"/,
  );
  assert.doesNotMatch(buttonTag(saving, "file-save"), /\sdisabled=""/);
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

const BUSY = /aria-busy="true"/;
const KEPT = /aria-disabled="true"/;

test("Save spins and keeps focus while its request runs, and Cancel never spins", () => {
  const editing = editedTo(editStarted(opened({ content: "a", editSha256: "b".repeat(64) })), "ab");
  const idle = html(model({ sheet: editing }));
  assert.doesNotMatch(buttonTag(idle, "file-save"), /aria-busy|aria-disabled/);
  const saving = html(model({ sheet: saveStarted(editing) }));
  assert.match(buttonTag(saving, "file-save"), BUSY);
  assert.match(buttonTag(saving, "file-save"), KEPT);
  assert.doesNotMatch(saving, /Cancel<\/button>.*aria-busy|aria-busy[^>]*>Cancel/);
});

test("Refresh spins while both reads run, and Close and Edit do not", () => {
  const sheet = opened({ content: "x", editSha256: "b".repeat(64) });
  const idle = html(model({ sheet }));
  assert.doesNotMatch(idle, BUSY);
  const busy = html(model({ sheet, refreshing: true }));
  assert.match(buttonTag(busy, "file-refresh"), BUSY);
  assert.match(buttonTag(busy, "file-refresh"), KEPT);
  for (const id of ["file-edit", "file-sheet-close"])
    assert.doesNotMatch(buttonTag(busy, id), BUSY, id);
});

test("Reload spins while the file is read again", () => {
  const editing = editedTo(editStarted(opened({ content: "a", editSha256: "b".repeat(64) })), "ab");
  const conflict = saveFinished(saveStarted(editing), { ok: false, status: 409, message: "x" });
  assert.doesNotMatch(buttonTag(html(model({ sheet: conflict })), "file-reload"), BUSY);
  const busy = html(model({ sheet: conflict, refreshing: true }));
  assert.match(buttonTag(busy, "file-reload"), BUSY);
});

test("the name form's Create and the delete confirmation spin while the change is sent", () => {
  const form = { kind: "file", folder: "/tmp" } as const;
  const idle = html(model({ tree: treeOf(), form, confirming: "/a.txt" }));
  assert.doesNotMatch(idle, BUSY);
  const busy = html(model({ tree: treeOf(), form, confirming: "/a.txt", working: true }));
  assert.match(buttonTag(busy, "file-delete-confirm"), BUSY);
  assert.match(buttonTag(busy, "file-delete-confirm"), KEPT);
  const create = busy.match(/<button[^>]*type="submit"[^>]*>/)?.[0] ?? "";
  assert.match(create, BUSY);
  assert.match(create, KEPT);
  // The buttons that act at once do not spin, even while a change is in flight.
  assert.equal((busy.match(/aria-busy="true"/g) ?? []).length, 2);
});

test("Retry spins while the folder loads again", () => {
  const failed = loaded(initialTree, "/", { ok: false, status: 503, message: "Try later." });
  assert.doesNotMatch(html(model({ tree: failed })), BUSY);
  const retrying = html(model({ tree: reloading(failed, "/") }));
  assert.match(retrying, /<button[^>]*aria-busy="true"[^>]*>Retry<\/button>/);
});

test("the toolbar is pinned with the target folder, the selection, the form and the notice", () => {
  const pinned = (out: string) =>
    out.match(/<div class="file-pinned"[^>]*>(.*?)<\/div><ul class="file-tree"/s)?.[1] ?? "";
  const none = pinned(html(model()));
  for (const id of ["file-new", "file-new-folder", "file-rename", "file-delete"])
    assert.match(none, new RegExp(`data-testid="${id}"`), id);
  assert.match(none, /data-testid="file-target-folder"[^>]*>\/</);
  assert.match(none, /data-testid="file-selection" data-state="none"/);
  const picked = pinned(html(model({ tree: treeOf() })));
  assert.match(picked, /data-testid="file-target-folder"[^>]*>\/</);
  assert.match(picked, /data-testid="file-selection" data-state="selected"[^>]*>\/a\.txt</);
  const inFolder = selecting(treeOf(), { path: "/tmp", opens: "folder" });
  assert.match(pinned(html(model({ tree: inFolder }))), /file-target-folder"[^>]*>\/tmp</);
  const open = pinned(
    html(
      model({
        tree: treeOf(),
        form: { kind: "file", folder: "/" },
        confirming: "/a.txt",
        notice: "That path changed.",
      }),
    ),
  );
  for (const wanted of ['data-testid="file-name"', "file-delete-confirm", "That path changed."])
    assert.ok(open.includes(wanted), wanted);
  assert.equal(html(model({ tree: treeOf() })).includes('class="file-tree"'), true);
});

const game = run([session(1)]);
test("the column shows the Files panel under a Files heading, with no tabs", () => {
  const files = { model: model({ tree: treeOf() }), onHold: noop };
  const out = renderToStaticMarkup(
    createElement(RunInspector, { game, decisions: [], panel: "files", files }),
  );
  assert.match(out, /<h2 id="inspector-title" tabindex="-1">Files<\/h2>/);
  assert.match(out, /data-testid="file-tree"/);
  assert.doesNotMatch(out, /role="tab|tablist|<h3>Status<\/h3>/);
});

test("N3: the overlay's close button names the panel it closes", () => {
  const files = { model: model(), onHold: noop };
  const close = (props: object) =>
    renderToStaticMarkup(
      createElement(RunInspector, { game, decisions: [], onClose: noop, ...props }),
    ).match(/<button[^>]*inspector-close[^>]*>[^<]*<\/button>/)?.[0];
  assert.match(close({ panel: "files", files })!, /data-state="files">Close files</);
  assert.match(close({ panel: "details", files })!, /data-state="details">Close details</);
  assert.match(close({})!, />Close details</);
});

test("the column shows Details by default, and when the run has no files", () => {
  const details = renderToStaticMarkup(createElement(RunInspector, { game, decisions: [] }));
  assert.match(details, /<h2 id="inspector-title" tabindex="-1">Run details<\/h2>/);
  assert.match(details, /<h3>Status<\/h3>/);
  assert.doesNotMatch(details, /file-tree|role="tab/);
  const files = { model: model(), onHold: noop };
  const shown = renderToStaticMarkup(
    createElement(RunInspector, { game, decisions: [], panel: "details", files }),
  );
  assert.match(shown, /Run details<\/h2>/);
  assert.doesNotMatch(shown, /file-tree/);
  // A run without files never shows the panel, whatever was asked.
  const without = renderToStaticMarkup(
    createElement(RunInspector, { game, decisions: [], panel: "files" }),
  );
  assert.match(without, /Run details<\/h2>/);
});
