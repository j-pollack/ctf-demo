"use client";
import React, { useState } from "react";
import { formatSize, nameOf } from "@/app/file-paths";
import { rowsOf, type EntryRow, type StatusRow } from "@/app/file-tree-state";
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
      <button type="submit" disabled={files.working}>
        {form.kind === "rename" ? "Rename" : "Create"}
      </button>
      <button type="button" onClick={files.cancelChange}>
        Cancel
      </button>
    </form>
  );
}

function Toolbar({ files }: { files: RunFilesModel }) {
  const none = !files.tree.selected || files.working;
  return (
    <div className="file-tools" role="toolbar" aria-label="Change files">
      <button
        type="button"
        disabled={none}
        onClick={() => files.beginNaming("file")}
        data-testid="file-new"
      >
        New file
      </button>
      <button
        type="button"
        disabled={none}
        onClick={() => files.beginNaming("folder")}
        data-testid="file-new-folder"
      >
        New folder
      </button>
      <button
        type="button"
        disabled={none}
        onClick={() => files.beginNaming("rename")}
        data-testid="file-rename"
      >
        Rename
      </button>
      <button type="button" disabled={none} onClick={files.askDelete} data-testid="file-delete">
        Delete
      </button>
    </div>
  );
}

function EntryButton({ row, onPick }: { row: EntryRow; onPick: (row: EntryRow) => void }) {
  const isDir = row.kind === "dir";
  return (
    <button
      type="button"
      className="file-row"
      style={{ "--depth": row.depth } as React.CSSProperties}
      data-testid="file-row"
      data-state={row.noAccess ? "no-access" : undefined}
      data-kind={row.kind}
      aria-current={row.selected ? "true" : undefined}
      aria-expanded={isDir && !row.noAccess ? row.open : undefined}
      onClick={() => onPick(row)}
    >
      <span className="file-glyph" aria-hidden="true">
        {isDir ? (row.open ? "▾" : "▸") : ""}
      </span>
      <span className="file-name">
        {row.name}
        {isDir && "/"}
      </span>
      {row.kind === "link" && <span className="file-target">→ {row.target}</span>}
      <span className="file-meta">
        {row.noAccess ? "no access" : isDir ? "" : formatSize(row.size)}
      </span>
    </button>
  );
}

function StatusItem({ row, files }: { row: StatusRow; files: RunFilesModel }) {
  return (
    <p
      className="file-status"
      style={{ "--depth": row.depth } as React.CSSProperties}
      data-state={row.state}
      role={row.state === "error" ? "alert" : "status"}
    >
      {row.message}
      {row.state === "error" && (
        <button type="button" className="link" onClick={() => void files.loadFolder(row.folder)}>
          Retry
        </button>
      )}
    </p>
  );
}

export function FileTree({ files }: { files: RunFilesModel }) {
  const root = files.tree.folders["/"];
  return (
    <div className="file-pane">
      <Toolbar files={files} />
      {files.form && (
        <NameFormView key={JSON.stringify(files.form)} files={files} form={files.form} />
      )}
      {files.confirming && (
        <div className="file-confirm" role="group" aria-label="Confirm delete">
          <span>Delete {files.confirming}?</span>
          <button
            type="button"
            disabled={files.working}
            onClick={() => void files.confirmDelete()}
            data-testid="file-delete-confirm"
          >
            Delete
          </button>
          <button type="button" onClick={files.cancelChange}>
            Cancel
          </button>
        </div>
      )}
      {files.notice && (
        <p className="error file-notice" role="alert">
          {files.notice}
        </p>
      )}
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
