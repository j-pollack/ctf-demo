import { test } from "node:test";
import assert from "node:assert/strict";
import {
  creationFolder,
  findEntry,
  initialTree,
  loaded,
  reloading,
  rowsOf,
  selectedEntry,
  toggled,
  toggleNeedsLoad,
  type TreeRow,
} from "../app/file-tree-state";
import type { FileEntry, FileResult, Listing } from "../app/file-api";

const at = "2026-12-02T10:00:00.000Z";
const file = (name: string, size = 1): FileEntry => ({
  name,
  kind: "file",
  opens: "file",
  size,
  modifiedAt: at,
});
const dir = (name: string): FileEntry => ({
  name,
  kind: "dir",
  opens: "folder",
  size: 4096,
  modifiedAt: at,
});
const link = (name: string, target: string, opens: FileEntry["opens"] = "file"): FileEntry => ({
  name,
  kind: "link",
  opens,
  size: 3,
  modifiedAt: at,
  target,
});
const ok = (entries: FileEntry[], truncated = false): FileResult<Listing> => ({
  ok: true,
  value: { entries, truncated },
});
const failed = (status: number, message = "Nope."): FileResult<Listing> => ({
  ok: false,
  status,
  message,
});
const entries = (rows: TreeRow[]) =>
  rows.flatMap((row) => (row.type === "entry" ? [`${row.depth}:${row.name}`] : []));

test("before the root loads the tree has one loading row", () => {
  assert.deepEqual(rowsOf(initialTree), [
    { type: "status", id: "/", depth: 0, state: "loading", message: "Loading…", folder: "/" },
  ]);
});

test("a loaded root lists its entries, with each folder open only after it was toggled", () => {
  let tree = loaded(initialTree, "/", ok([dir("tmp"), file("a.txt")]));
  assert.deepEqual(entries(rowsOf(tree)), ["0:tmp", "0:a.txt"]);
  assert.equal(toggleNeedsLoad(tree, "/tmp"), true);
  tree = toggled(tree, "/tmp");
  assert.deepEqual(
    rowsOf(tree).map((row) => row.type === "status" && row.state),
    [false, "loading", false],
  );
  tree = loaded(tree, "/tmp", ok([file("flag.txt")]));
  assert.deepEqual(entries(rowsOf(tree)), ["0:tmp", "1:flag.txt", "0:a.txt"]);
  assert.equal(toggleNeedsLoad(toggled(tree, "/tmp"), "/tmp"), false);
  assert.deepEqual(entries(rowsOf(toggled(tree, "/tmp"))), ["0:tmp", "0:a.txt"]);
  assert.equal(toggleNeedsLoad(toggled(toggled(tree, "/tmp"), "/tmp"), "/tmp"), false);
});

test("an entry row carries what the tree shows of it", () => {
  const tree = loaded(initialTree, "/", ok([dir("tmp"), link("pointer", "/tmp/flag.txt")]));
  const [folder, pointer] = rowsOf(tree);
  assert.deepEqual(folder, {
    type: "entry",
    path: "/tmp",
    name: "tmp",
    kind: "dir",
    opens: "folder",
    depth: 0,
    size: 4096,
    modifiedAt: at,
    open: false,
    noAccess: false,
    selected: false,
  });
  assert.equal(pointer.type === "entry" && pointer.target, "/tmp/flag.txt");
});

test("N2: a link to a folder expands like a folder, and any other link does not", () => {
  let tree = loaded(
    initialTree,
    "/",
    ok([link("to-dir", "/tmp", "folder"), link("broken", "/nope", "none"), link("to-file", "a")]),
  );
  tree = toggled(tree, "/to-dir");
  tree = loaded(tree, "/to-dir", ok([file("inside.txt")]));
  assert.deepEqual(entries(rowsOf(tree)), ["0:to-dir", "1:inside.txt", "0:broken", "0:to-file"]);
  // Only a link to a folder shows children, even when something marks the others open.
  const forced = { ...tree, open: ["/", "/to-dir", "/broken", "/to-file"] };
  assert.deepEqual(entries(rowsOf(forced)), ["0:to-dir", "1:inside.txt", "0:broken", "0:to-file"]);
});

test("a folder that answers 403 is marked no access and closes", () => {
  let tree = loaded(initialTree, "/", ok([dir("secret-stash")]));
  tree = loaded(toggled(tree, "/secret-stash"), "/secret-stash", failed(403));
  const rows = rowsOf(tree);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type === "entry" && rows[0].noAccess, true);
  assert.equal(rows[0].type === "entry" && rows[0].open, false);
});

test("another failure shows a message row under the folder, and a retry loads again", () => {
  let tree = loaded(initialTree, "/", ok([dir("tmp")]));
  tree = loaded(toggled(tree, "/tmp"), "/tmp", failed(503, "Try later."));
  assert.deepEqual(rowsOf(tree)[1], {
    type: "status",
    id: "/tmp",
    depth: 1,
    state: "error",
    message: "Try later.",
    folder: "/tmp",
  });
  assert.equal(toggleNeedsLoad(toggled(tree, "/tmp"), "/tmp"), true);
});

test("loading a failed folder again keeps its error row and marks it as retrying", () => {
  let tree = loaded(initialTree, "/", ok([dir("tmp")]));
  tree = loaded(toggled(tree, "/tmp"), "/tmp", failed(503, "Try later."));
  const row = rowsOf(reloading(tree, "/tmp"))[1];
  assert.equal(row.type === "status" && row.state, "error");
  assert.equal(row.type === "status" && row.retrying, true);
  assert.equal(
    rowsOf(tree)[1].type === "status" && (rowsOf(tree)[1] as { retrying?: boolean }).retrying,
    undefined,
  );
  const again = loaded(reloading(tree, "/tmp"), "/tmp", ok([file("a")]));
  assert.equal(rowsOf(again)[1].type, "entry");
});

test("a listing cut at the entry cap says more are not shown", () => {
  const tree = loaded(initialTree, "/", ok([file("a")], true));
  const last = rowsOf(tree).at(-1);
  assert.equal(last?.type === "status" && last.state, "truncated");
  assert.equal(last?.type === "status" && last.depth, 0);
});

test("the root stays open and a root failure is an error row", () => {
  assert.equal(toggled(initialTree, "/").open.includes("/"), true);
  const tree = loaded(initialTree, "/", failed(409, "This run’s files can’t be opened now."));
  assert.deepEqual(rowsOf(tree), [
    {
      type: "status",
      id: "/",
      depth: 0,
      state: "error",
      message: "This run’s files can’t be opened now.",
      folder: "/",
    },
  ]);
});

test("a selected entry is marked, found again, and names where a new entry goes", () => {
  const tree = loaded(
    loaded(toggled(loaded(initialTree, "/", ok([dir("tmp")])), "/tmp"), "/tmp", ok([file("n.md")])),
    "/",
    ok([dir("tmp")]),
  );
  assert.equal(creationFolder(null), "/");
  const folder = { path: "/tmp", opens: "folder" as const };
  const inside = { path: "/tmp/n.md", opens: "file" as const };
  assert.equal(creationFolder(folder), "/tmp");
  assert.equal(creationFolder(inside), "/tmp");
  // A link to a folder takes new items itself, since its path leads into the folder.
  assert.equal(creationFolder({ path: "/tmp/shortcut", opens: "folder" }), "/tmp/shortcut");
  // A link that opens a file or nothing, like a pipe, takes them beside it.
  assert.equal(creationFolder({ path: "/tmp/ln", opens: "file" }), "/tmp");
  assert.equal(creationFolder({ path: "/tmp/pipe", opens: "none" }), "/tmp");
  assert.equal(findEntry(tree, "/tmp/n.md")?.name, "n.md");
  assert.equal(findEntry(tree, "/tmp/none"), undefined);
  assert.equal(selectedEntry({ ...tree, selected: inside })?.size, 1);
  const marked = rowsOf({ ...tree, selected: inside }).filter(
    (row) => row.type === "entry" && row.selected,
  );
  assert.equal(marked.length, 1);
});
