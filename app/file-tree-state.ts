import { joinPath, parentOf } from "@/app/file-paths";
import type { FileEntry, FileResult, Listing } from "@/app/file-api";

// The tree as the page holds it: each folder's listing by path, which folders are open, and the
// entry the player last picked. A folder loads when it is first opened.
export type Folder =
  | { status: "loading" }
  | { status: "ready"; entries: FileEntry[]; truncated: boolean }
  // `retrying` keeps the error row on screen, with its Retry busy, while the folder loads again.
  | { status: "error"; code: number; message: string; retrying?: boolean };
export type Selection = { path: string; opens: FileEntry["opens"] };
export type TreeState = {
  folders: Readonly<Record<string, Folder>>;
  open: readonly string[];
  selected: Selection | null;
};

export type EntryRow = {
  type: "entry";
  path: string;
  name: string;
  kind: FileEntry["kind"];
  opens: FileEntry["opens"];
  depth: number;
  size: number;
  modifiedAt: string;
  target?: string;
  open: boolean;
  noAccess: boolean;
  selected: boolean;
};
export type StatusRow = {
  type: "status";
  id: string;
  depth: number;
  state: "loading" | "error" | "truncated";
  message: string;
  retrying?: boolean;
  // The folder whose listing this row speaks for, which a retry loads again.
  folder: string;
};
export type TreeRow = EntryRow | StatusRow;

export const initialTree: TreeState = {
  folders: { "/": { status: "loading" } },
  open: ["/"],
  selected: null,
};

const NO_ACCESS = 403;
const TRUNCATED_TEXT = "This folder has more entries than are shown.";

const without = (open: readonly string[], path: string) => open.filter((item) => item !== path);

// Whether opening this folder has to fetch it: it is closed and has no listing.
export const toggleNeedsLoad = (tree: TreeState, path: string) =>
  !tree.open.includes(path) && tree.folders[path]?.status !== "ready";

// A closed folder opens, loading when it has no listing. An open one closes. The root stays open.
export function toggled(tree: TreeState, path: string): TreeState {
  if (path === "/") return tree;
  if (tree.open.includes(path)) return { ...tree, open: without(tree.open, path) };
  return {
    ...tree,
    open: [...tree.open, path],
    folders: toggleNeedsLoad(tree, path)
      ? { ...tree.folders, [path]: { status: "loading" } }
      : tree.folders,
  };
}

// Marks a folder as loading again without dropping what it showed. A failed folder that was
// closed stays closed.
export function reloading(tree: TreeState, path: string): TreeState {
  const folder = tree.folders[path];
  if (folder?.status === "ready") return tree;
  const next: Folder =
    folder?.status === "error" ? { ...folder, retrying: true } : { status: "loading" };
  return { ...tree, folders: { ...tree.folders, [path]: next } };
}

// A listing that came back. A folder the player cannot enter closes, so a second click tries again.
export function loaded(tree: TreeState, path: string, result: FileResult<Listing>): TreeState {
  const folder: Folder = result.ok
    ? { status: "ready", ...result.value }
    : { status: "error", code: result.status, message: result.message };
  const shut = !result.ok && result.status === NO_ACCESS;
  return {
    ...tree,
    folders: { ...tree.folders, [path]: folder },
    open: shut ? without(tree.open, path) : tree.open,
  };
}

export const selecting = (tree: TreeState, selected: Selection): TreeState => ({
  ...tree,
  selected,
});

function rowsIn(tree: TreeState, folder: string, depth: number): TreeRow[] {
  const state = tree.folders[folder];
  const status = (kind: StatusRow["state"], message: string): StatusRow => ({
    type: "status",
    id: folder,
    depth,
    state: kind,
    message,
    folder,
  });
  if (!state || state.status === "loading") return [status("loading", "Loading…")];
  if (state.status === "error")
    return [{ ...status("error", state.message), ...(state.retrying && { retrying: true }) }];
  const rows = state.entries.flatMap((entry): TreeRow[] => {
    const path = joinPath(folder, entry.name);
    const child = tree.folders[path];
    const open = tree.open.includes(path);
    const row: EntryRow = {
      type: "entry",
      path,
      name: entry.name,
      kind: entry.kind,
      opens: entry.opens,
      depth,
      size: entry.size,
      modifiedAt: entry.modifiedAt,
      ...(entry.target !== undefined && { target: entry.target }),
      open,
      noAccess: child?.status === "error" && child.code === NO_ACCESS,
      selected: tree.selected?.path === path,
    };
    return open && entry.opens === "folder" ? [row, ...rowsIn(tree, path, depth + 1)] : [row];
  });
  return state.truncated ? [...rows, status("truncated", TRUNCATED_TEXT)] : rows;
}

export const rowsOf = (tree: TreeState) => rowsIn(tree, "/", 0);

export function findEntry(tree: TreeState, path: string): FileEntry | undefined {
  const folder = tree.folders[parentOf(path)];
  const name = path.slice(path.lastIndexOf("/") + 1);
  return folder?.status === "ready"
    ? folder.entries.find((entry) => entry.name === name)
    : undefined;
}

export const selectedEntry = (tree: TreeState) =>
  tree.selected ? findEntry(tree, tree.selected.path) : undefined;

// A new file or folder goes in the selected folder or link to a folder, beside any other selected
// entry, or in the root.
export function creationFolder(selected: Selection | null) {
  if (!selected) return "/";
  return selected.opens === "folder" ? selected.path : parentOf(selected.path);
}
