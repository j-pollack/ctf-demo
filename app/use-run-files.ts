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
} from "@/app/file-tree-state";

// What the name form is for: a new file or folder in a folder, or a new name for an entry.
export type NameForm =
  | { kind: "file" | "folder"; folder: string }
  | { kind: "rename"; path: string };

// The files of one run: the tree, the sheet, and every call to the run's file routes. The caller
// keys it by run, so a run's state never carries over to another.
export function useRunFiles(gameId: string) {
  const [tree, setTree] = useState(initialTree);
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [form, setForm] = useState<NameForm | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const loadFolder = useCallback(
    async (path: string) => {
      setTree((current) => reloading(current, path));
      const result = await api.listFolder(gameId, path);
      if (live.current) setTree((current) => loaded(current, path, result));
    },
    [gameId],
  );
  useEffect(() => void loadFolder("/"), [loadFolder]);

  const readInto = useCallback(
    async (path: string) => {
      const result = await api.readFile(gameId, path);
      if (live.current) setSheet((current) => current && readArrived(current, path, result));
    },
    [gameId],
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
    setTree((current) => selecting(current, { path: row.path, kind: row.kind }));
    if (row.kind === "dir") toggleFolder(row.path);
    else openFile(row.path);
  };

  const refresh = () => {
    if (!sheet) return;
    setSheet(reloadStarted(sheet));
    void readInto(sheet.path);
    void loadFolder(parentOf(sheet.path));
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
    const selected = tree.selected;
    const folder = creationFolder(selected);
    if (!selected || !folder) return;
    setNotice(null);
    setConfirming(null);
    setForm(kind === "rename" ? { kind, path: selected.path } : { kind, folder });
  };

  const submitName = async (name: string) => {
    const problem = nameProblem(name);
    if (!form || problem) return setNotice(problem);
    if (form.kind === "rename") {
      if (!mayRemove(form.path)) return;
      const to = joinPath(parentOf(form.path), name);
      const kind = tree.selected?.kind ?? "file";
      return change(
        () => api.renameEntry(gameId, form.path, to),
        () => {
          setSheet((current) => removed(current, form.path));
          setTree((current) => selecting(current, { path: to, kind }));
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
            kind: isFile ? "file" : "dir",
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
