"use client";
import React, { useEffect, useRef, useState } from "react";
import { Button } from "@/app/button";
import { formatSize, nameOf } from "@/app/file-paths";
import { creationFolder, rowsOf, type EntryRow, type StatusRow } from "@/app/file-tree-state";
import type { NameForm, RunFilesModel } from "@/app/use-run-files";

const FORM_LABEL = (form: NameForm) =>
  form.kind === "rename"
    ? `New name for ${nameOf(form.path)}`
    : `${form.kind === "file" ? "New file" : "New folder"} in ${form.folder}`;

// The name of a new entry, or the new name of one. Enter sends it and Escape leaves it.
function NameFormView({ files, form }: { files: RunFilesModel; form: NameForm }) {
  const [name, setName] = useState(form.kind === "rename" ? nameOf(form.path) : "");
  return (
    <form
      className="file-form"
      onSubmit={(event) => {
        event.preventDefault();
        void files.submitName(name);
      }}
    >
      <label>
        {FORM_LABEL(form)}
        <input
          data-testid="file-name"
          value={name}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <Button type="submit" busy={files.working} keepFocus>
        {form.kind === "rename" ? "Rename" : "Create"}
      </Button>
      <Button type="button" onClick={files.cancelChange}>
        Cancel
      </Button>
    </form>
  );
}

function Toolbar({ files }: { files: RunFilesModel }) {
  const { working } = files;
  const nothing = !files.tree.selected || working;
  return (
    <div className="file-tools" role="toolbar" aria-label="Change files" data-testid="file-toolbar">
      <Button
        type="button"
        disabled={working}
        onClick={() => files.beginNaming("file")}
        data-testid="file-new"
      >
        New file
      </Button>
      <Button
        type="button"
        disabled={working}
        onClick={() => files.beginNaming("folder")}
        data-testid="file-new-folder"
      >
        New folder
      </Button>
      <Button
        type="button"
        disabled={nothing}
        onClick={() => files.beginNaming("rename")}
        data-testid="file-rename"
      >
        Rename
      </Button>
      <Button type="button" disabled={nothing} onClick={files.askDelete} data-testid="file-delete">
        Delete
      </Button>
    </div>
  );
}

// Where a new file or folder will go and which entry Rename and Delete act on, so neither is a
// guess however far the tree is scrolled.
function Target({ files }: { files: RunFilesModel }) {
  const { selected } = files.tree;
  return (
    <p className="file-where">
      <span>
        New items go in <code data-testid="file-target-folder">{creationFolder(selected)}</code>
      </span>
      {selected ? (
        <span>
          Selected{" "}
          <code data-testid="file-selection" data-state="selected">
            {selected.path}
          </code>
        </span>
      ) : (
        <span data-testid="file-selection" data-state="none">
          Nothing selected
        </span>
      )}
    </p>
  );
}

// Levels past this one indent no further, so a deep tree stays inside a phone's width.
const MAX_INDENT_DEPTH = 5;
const indentOf = (depth: number) =>
  ({ "--depth": Math.min(depth, MAX_INDENT_DEPTH) }) as React.CSSProperties;
const UNOPENABLE_TEXT = "can’t be opened: it is not a file or a folder.";

// A row that opens nothing is `aria-disabled` and not `disabled`, so it can still be focused and
// selected for Rename and Delete.
function EntryButton({ row, onPick }: { row: EntryRow; onPick: (row: EntryRow) => void }) {
  const isFolder = row.opens === "folder";
  const unopenable = row.opens === "none";
  return (
    <Button
      type="button"
      className="file-row"
      style={indentOf(row.depth)}
      title={unopenable ? `${row.path} ${UNOPENABLE_TEXT}` : row.path}
      data-testid="file-row"
      data-state={row.noAccess ? "no-access" : unopenable ? "unopenable" : undefined}
      data-kind={row.kind}
      aria-current={row.selected ? "true" : undefined}
      aria-disabled={unopenable || undefined}
      aria-expanded={isFolder && !row.noAccess ? row.open : undefined}
      onClick={() => onPick(row)}
    >
      <span className="file-glyph" aria-hidden="true">
        {isFolder ? (row.open ? "▾" : "▸") : ""}
      </span>
      <span className="file-name">
        {row.name}
        {row.kind === "dir" && "/"}
      </span>
      {row.kind === "link" && <span className="file-target">→ {row.target}</span>}
      <span className="file-meta">
        {row.noAccess ? "no access" : isFolder ? "" : formatSize(row.size)}
      </span>
    </Button>
  );
}

function StatusItem({ row, files }: { row: StatusRow; files: RunFilesModel }) {
  return (
    <p
      className="file-status"
      style={indentOf(row.depth)}
      data-state={row.state}
      role={row.state === "error" ? "alert" : "status"}
    >
      {row.message}
      {row.state === "error" && (
        <Button
          type="button"
          className="link"
          busy={row.retrying}
          keepFocus
          onClick={() => void files.loadFolder(row.folder)}
        >
          Retry
        </Button>
      )}
    </p>
  );
}

// The top of the Files panel stays in view while the tree scrolls beneath it. It tells the panel's
// scroller its height, so a row reached by keyboard is scrolled clear of it.
function PinnedHeader({ files }: { files: RunFilesModel }) {
  const header = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = header.current;
    const scroller = element?.closest<HTMLElement>(".inspector");
    if (!element || !scroller) return;
    const observer = new ResizeObserver(() =>
      scroller.style.setProperty("scroll-padding-top", `${element.offsetHeight}px`),
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
      scroller.style.removeProperty("scroll-padding-top");
    };
  }, []);
  return (
    <div className="file-pinned" ref={header} data-testid="file-pinned">
      <Toolbar files={files} />
      <Target files={files} />
      {files.form && (
        <NameFormView key={JSON.stringify(files.form)} files={files} form={files.form} />
      )}
      {files.confirming && (
        <div className="file-confirm" role="group" aria-label="Confirm delete">
          <span>Delete {files.confirming}?</span>
          <Button
            type="button"
            busy={files.working}
            keepFocus
            onClick={() => void files.confirmDelete()}
            data-testid="file-delete-confirm"
          >
            Delete
          </Button>
          <Button type="button" onClick={files.cancelChange}>
            Cancel
          </Button>
        </div>
      )}
      {files.notice && (
        <p className="error file-notice" role="alert">
          {files.notice}
        </p>
      )}
    </div>
  );
}

export function FileTree({ files }: { files: RunFilesModel }) {
  const root = files.tree.folders["/"];
  return (
    <div className="file-pane">
      <PinnedHeader files={files} />
      <ul className="file-tree" data-testid="file-tree" data-state={root?.status ?? "loading"}>
        {rowsOf(files.tree).map((row) => (
          <li key={row.type === "entry" ? row.path : `${row.id}:${row.state}`}>
            {row.type === "entry" ? (
              <EntryButton row={row} onPick={files.pick} />
            ) : (
              <StatusItem row={row} files={files} />
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
