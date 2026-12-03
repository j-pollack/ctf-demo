"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "@/app/file-api";
import { joinPath, nameProblem, parentOf } from "@/app/file-paths";
import {
  closeRequested,
  DISCARD_TEXT,
  editedTo,
  editStarted,
  openRequested,
  readArrived,
  reloaded,
  reloadStarted,
  removalRequested,
  removed,
  saveFinished,
  saveStarted,
  sheetFor,
  shownFile,
  type SheetState,
} from "@/app/file-sheet-state";
import {
  creationFolder,
  initialTree,
  loaded,
  reloading,
  selecting,
  toggled,
  toggleNeedsLoad,
  type EntryRow,
  type TreeState,
} from "@/app/file-tree-state";

// What the name form is for: a new file or folder in a folder, or a new name for an entry.
export type NameForm =
  | { kind: "file" | "folder"; folder: string }
  | { kind: "rename"; path: string };

// Everything the player has open in one run's files.
export type Slice = {
  tree: TreeState;
  sheet: SheetState | null;
  form: NameForm | null;
  confirming: string | null;
  notice: string | null;
  // A name form or a delete confirmation is being sent.
  working: boolean;
  // The path whose reads are running again after Refresh or Reload.
  refreshing: string | null;
};
const BLANK: Slice = {
  tree: initialTree,
  sheet: null,
  form: null,
  confirming: null,
  notice: null,
  working: false,
  refreshing: null,
};
type Update<T> = T | ((current: T) => T);

// The slices after one field of one run's slice changed. Other runs' slices are untouched.
export function patched<K extends keyof Slice>(
  all: Readonly<Record<string, Slice>>,
  id: string,
  key: K,
  value: Update<Slice[K]>,
): Readonly<Record<string, Slice>> {
  const current = all[id] ?? BLANK;
  const next =
    typeof value === "function" ? (value as (c: Slice[K]) => Slice[K])(current[key]) : value;
  return { ...all, [id]: { ...current, [key]: next } };
}

// The files of the runs the player has opened, and every call to a run's file routes. A run's
// state is kept under its id, so switching runs shows that run's own tree, sheet and draft, and
// a reply that arrives late lands in the run it was asked for. Nothing is listed until `begin`,
// because every listing is logged as a player action and shown to the monitor.
export function useRunFiles(gameId: string) {
  const [slices, setSlices] = useState<Readonly<Record<string, Slice>>>({});
  const { tree, sheet, form, confirming, notice, working, refreshing } = slices[gameId] ?? BLANK;
  const live = useRef(false);
  const begun = useRef(new Set<string>());
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const patch = useCallback(
    <K extends keyof Slice>(id: string, key: K, value: Update<Slice[K]>) =>
      setSlices((all) => patched(all, id, key, value)),
    [],
  );
  const setTree = (value: Update<TreeState>) => patch(gameId, "tree", value);
  const setSheet = (value: Update<SheetState | null>) => patch(gameId, "sheet", value);
  const setForm = (value: NameForm | null) => patch(gameId, "form", value);
  const setConfirming = (value: string | null) => patch(gameId, "confirming", value);
  const setNotice = (value: string | null) => patch(gameId, "notice", value);
  const setWorking = (value: boolean) => patch(gameId, "working", value);

  const loadFolder = useCallback(
    async (path: string) => {
      patch(gameId, "tree", (current) => reloading(current, path));
      const result = await api.listFolder(gameId, path);
      if (live.current) patch(gameId, "tree", (current) => loaded(current, path, result));
    },
    [gameId, patch],
  );
  // Lists the root the first time the Files panel shows for this run.
  const begin = useCallback(() => {
    if (begun.current.has(gameId)) return;
    begun.current.add(gameId);
    void loadFolder("/");
  }, [gameId, loadFolder]);

  const readInto = useCallback(
    async (path: string) => {
      const result = await api.readFile(gameId, path);
      if (live.current)
        patch(gameId, "sheet", (current) => current && readArrived(current, path, result));
    },
    [gameId, patch],
  );

  const openFile = (path: string) => {
    const next = sheet ? openRequested(sheet, path) : sheetFor(path);
    setSheet(next);
    if (next.path === path && next.read.status === "loading") void readInto(path);
  };
  // Warns, once, before a change takes away a file that has unsaved changes. True when it may go on.
  const mayRemove = (path: string) => {
    const { state, proceed } = removalRequested(sheet, path);
    if (!proceed) {
      setSheet(state);
      setNotice(DISCARD_TEXT);
    }
    return proceed;
  };

  const toggleFolder = (path: string) => {
    if (toggleNeedsLoad(tree, path)) void loadFolder(path);
    setTree((current) => toggled(current, path));
  };
  const pick = (row: EntryRow) => {
    setNotice(null);
    setTree((current) => selecting(current, { path: row.path, opens: row.opens }));
    // A row that opens nothing is only selected, so Rename and Delete still reach it.
    if (row.opens === "folder") toggleFolder(row.path);
    else if (row.opens === "file") openFile(row.path);
  };

  // Reads the file and its folder again. It is busy until both reads are back.
  const refresh = async () => {
    if (!sheet) return;
    const { path } = sheet;
    setSheet(reloadStarted(sheet));
    patch(gameId, "refreshing", path);
    await Promise.all([readInto(path), loadFolder(parentOf(path))]);
    if (!live.current) return;
    patch(gameId, "refreshing", (current) => (current === path ? null : current));
    setSheet((current) => (current && current.path === path ? reloaded(current) : current));
  };

  const save = async () => {
    const file = sheet && shownFile(sheet);
    if (!sheet || sheet.draft === null || !file?.editSha256) return;
    const { path } = sheet;
    setSheet(saveStarted(sheet));
    const result = await api.saveFile(gameId, path, sheet.draft, file.editSha256);
    if (!live.current) return;
    setSheet((current) => current && saveFinished(current, result));
    if (result.ok) {
      void readInto(path);
      void loadFolder(parentOf(path));
    }
  };

  // Runs one change. A refusal stays in the notice, and the form or confirmation stays open to fix.
  const change = async (call: () => Promise<api.FileResult<true>>, then: () => void) => {
    setWorking(true);
    setNotice(null);
    const result = await call();
    if (!live.current) return;
    setWorking(false);
    if (!result.ok) return setNotice(result.message);
    setForm(null);
    setConfirming(null);
    then();
  };

  const beginNaming = (kind: "file" | "folder" | "rename") => {
    const { selected } = tree;
    const next: NameForm | null =
      kind === "rename"
        ? selected && { kind, path: selected.path }
        : { kind, folder: creationFolder(selected) };
    if (!next) return;
    setNotice(null);
    setConfirming(null);
    setForm(next);
  };

  const submitName = async (name: string) => {
    const problem = nameProblem(name);
    if (!form || problem) return setNotice(problem);
    if (form.kind === "rename") {
      if (!mayRemove(form.path)) return;
      const to = joinPath(parentOf(form.path), name);
      const opens = tree.selected?.opens ?? "file";
      return change(
        () => api.renameEntry(gameId, form.path, to),
        () => {
          setSheet((current) => removed(current, form.path));
          setTree((current) => selecting(current, { path: to, opens }));
          void loadFolder(parentOf(to));
        },
      );
    }
    const path = joinPath(form.folder, name);
    const isFile = form.kind === "file";
    return change(
      () => (isFile ? api.createFile(gameId, path) : api.makeFolder(gameId, path)),
      () => {
        setTree((current) =>
          selecting(current.open.includes(form.folder) ? current : toggled(current, form.folder), {
            path,
            opens: isFile ? "file" : "folder",
          }),
        );
        void loadFolder(form.folder);
        if (isFile) openFile(path);
      },
    );
  };

  const confirmDelete = () => {
    if (!confirming) return;
    const path = confirming;
    if (!mayRemove(path)) return;
    return change(
      () => api.deleteEntry(gameId, path),
      () => {
        setSheet((current) => removed(current, path));
        setTree((current) => ({ ...current, selected: null }));
        void loadFolder(parentOf(path));
      },
    );
  };

  return {
    tree,
    sheet,
    form,
    confirming,
    notice,
    working,
    refreshing: !!sheet && refreshing === sheet.path,
    begin,
    loadFolder,
    pick,
    refresh,
    save,
    beginNaming,
    submitName,
    confirmDelete,
    cancelChange: () => {
      setForm(null);
      setConfirming(null);
      setNotice(null);
    },
    askDelete: () => {
      if (!tree.selected) return;
      setNotice(null);
      setForm(null);
      setConfirming(tree.selected.path);
    },
    edit: () => setSheet((current) => current && editStarted(current)),
    stopEdit: () => setSheet((current) => current && { ...current, draft: null, warned: false }),
    editTo: (text: string) => setSheet((current) => current && editedTo(current, text)),
    close: () => setSheet((current) => current && closeRequested(current)),
  };
}

export type RunFilesModel = ReturnType<typeof useRunFiles>;
