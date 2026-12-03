"use client";
import React, { useEffect, useRef } from "react";
import { useShortcut } from "@ui-sdk/react/shortcuts";
import { FileSheet } from "@/app/file-sheet";
import { FileTree } from "@/app/file-tree";
import { findEntry } from "@/app/file-tree-state";
import type { RunFilesModel } from "@/app/use-run-files";

// The Files panel of the side column: the tree in the column and, over the sessions, the sheet of
// the file that is open. It renders only while the panel shows, and lists the run's root the first
// time. `onHold` tells the console while Escape belongs here, so that closing a sheet or a form
// does not also close the details overlay.
export function RunFiles({
  files,
  onHold,
}: {
  files: RunFilesModel;
  onHold: (held: boolean) => void;
}) {
  const { begin } = files;
  useEffect(() => begin(), [begin]);
  const treeRef = useRef<HTMLDivElement>(null);
  const sheetOpen = !!files.sheet?.open;
  const holding = sheetOpen || !!files.form || !!files.confirming;
  useEffect(() => onHold(holding), [holding, onHold]);
  useEffect(() => () => onHold(false), [onHold]);
  useShortcut(
    holding ? "escape" : null,
    () => (files.form || files.confirming ? files.cancelChange() : files.close()),
    { allowInInput: true },
  );
  // Closing the sheet returns focus to the row it was opened from.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !sheetOpen)
      treeRef.current?.querySelector<HTMLElement>('[aria-current="true"]')?.focus();
    wasOpen.current = sheetOpen;
  }, [sheetOpen]);
  const modifiedAt = files.sheet ? findEntry(files.tree, files.sheet.path)?.modifiedAt : undefined;
  return (
    <>
      <div ref={treeRef}>
        <FileTree files={files} />
      </div>
      <FileSheet files={files} modifiedAt={modifiedAt} />
    </>
  );
}
